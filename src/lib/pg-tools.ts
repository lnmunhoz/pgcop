import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { access, constants } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class PgToolsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PgToolsError";
  }
}

export interface PgTool {
  path: string;
  version: string;
  major: number;
}

/** A pg_dump and pg_restore of the same major version. */
export interface PgToolset {
  major: number;
  pgDump: PgTool;
  pgRestore: PgTool;
}

export interface SelectedToolset {
  toolset: PgToolset;
  warnings: string[];
}

/**
 * Directories that ship pg_dump but are commonly left off PATH: Homebrew
 * keeps libpq keg-only, and Postgres.app / distro packages version their
 * bin directories.
 */
const STATIC_DIRS = [
  "/opt/homebrew/opt/libpq/bin",
  "/usr/local/opt/libpq/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
];

const VERSIONED_PARENTS = [
  "/Applications/Postgres.app/Contents/Versions",
  "/usr/lib/postgresql",
  "/usr/pgsql",
  "/opt/homebrew/opt",
  "/usr/local/opt",
];

function isExecutable(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    access(path, constants.X_OK, (err) => resolve(!err));
  });
}

async function versionedDirs(): Promise<string[]> {
  const found: string[] = [];

  for (const parent of VERSIONED_PARENTS) {
    let entries: string[];
    try {
      entries = await readdir(parent);
    } catch {
      continue;
    }

    for (const entry of entries) {
      // Homebrew's opt directory holds every formula; only the postgres and
      // libpq ones are worth probing.
      if (
        parent.endsWith("/opt") &&
        !entry.startsWith("postgresql") &&
        !entry.startsWith("libpq")
      ) {
        continue;
      }
      found.push(join(parent, entry, "bin"));
    }
  }

  return found;
}

async function candidatePaths(name: string): Promise<string[]> {
  const paths: string[] = [];

  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (dir) paths.push(join(dir, name));
  }

  for (const dir of STATIC_DIRS) {
    paths.push(join(dir, name));
  }

  for (const dir of await versionedDirs()) {
    paths.push(join(dir, name));
  }

  return paths;
}

async function readVersion(path: string): Promise<PgTool | null> {
  try {
    const { stdout } = await execFileAsync(path, ["--version"]);
    // e.g. "pg_dump (PostgreSQL) 17.2" or "... 16.4 (Homebrew)"
    const match = stdout.match(/(\d+)(?:\.(\d+))?/);
    if (!match) return null;
    return {
      path,
      version: stdout.trim(),
      major: Number(match[1]),
    };
  } catch {
    return null;
  }
}

/** Every distinct major version of `name` installed on this machine. */
async function findAll(name: string): Promise<Map<number, PgTool>> {
  const byMajor = new Map<number, PgTool>();

  for (const path of await candidatePaths(name)) {
    if (!(await isExecutable(path))) continue;
    const tool = await readVersion(path);
    if (!tool) continue;
    // First hit for a major wins, so PATH order still decides between two
    // installs of the same version.
    if (!byMajor.has(tool.major)) {
      byMajor.set(tool.major, tool);
    }
  }

  return byMajor;
}

const INSTALL_HINT =
  process.platform === "darwin"
    ? "Install them with: brew install libpq && brew link --force libpq\n(or install Postgres.app, which bundles them)"
    : "Install the postgresql-client package for your distribution.";

/**
 * Every usable pg_dump/pg_restore pair, newest first. A major version with
 * only one of the two binaries is unusable and is left out.
 */
export async function discoverToolsets(): Promise<PgToolset[]> {
  const [dumps, restores] = await Promise.all([
    findAll("pg_dump"),
    findAll("pg_restore"),
  ]);

  const toolsets: PgToolset[] = [];
  for (const [major, pgDump] of dumps) {
    const pgRestore = restores.get(major);
    if (pgRestore) {
      toolsets.push({ major, pgDump, pgRestore });
    }
  }

  if (toolsets.length === 0) {
    throw new PgToolsError(
      `pgcop needs the PostgreSQL client tools, but could not find a matching pg_dump and pg_restore.\n${INSTALL_HINT}`
    );
  }

  return toolsets.sort((a, b) => b.major - a.major);
}

function majorInstallHint(major: number): string {
  return process.platform === "darwin"
    ? `Install a matching client with: brew install postgresql@${major}`
    : `Install the postgresql-client-${major} package for your distribution.`;
}

/**
 * Pick the client version to run this copy with.
 *
 * pg_dump must be at least as new as the server it reads, or it refuses to
 * run. It must also be no newer than the server it writes to, because a
 * newer pg_dump emits session settings (such as `transaction_timeout` in 17)
 * that an older server rejects.
 */
export function selectToolset(
  toolsets: PgToolset[],
  sourceMajor: number,
  targetMajor: number
): SelectedToolset {
  const usable = toolsets.filter((set) => set.major >= sourceMajor);

  if (usable.length === 0) {
    const newest = toolsets[0];
    throw new PgToolsError(
      `The source server is PostgreSQL ${sourceMajor} but the newest pg_dump installed is ${newest.major}. ` +
        `pg_dump must be at least as new as the server it reads.\n` +
        `Found at: ${newest.pgDump.path}\n${majorInstallHint(sourceMajor)}`
    );
  }

  const warnings: string[] = [];

  // Newest client the target still understands.
  const compatible = usable.filter((set) => set.major <= targetMajor);
  if (compatible.length > 0) {
    return { toolset: compatible[0], warnings };
  }

  // Nothing old enough for the target: take the closest above and say so.
  const closest = usable[usable.length - 1];

  if (targetMajor < sourceMajor) {
    warnings.push(
      `Target server is PostgreSQL ${targetMajor} but the source is ${sourceMajor}. ` +
        `Restoring to an older major version can fail on newer features.`
    );
  } else {
    warnings.push(
      `Using pg_dump ${closest.major} against a PostgreSQL ${targetMajor} target. ` +
        `A newer client emits settings the older server does not recognise, so the ` +
        `restore may report ignored errors.\n${majorInstallHint(targetMajor)}`
    );
  }

  return { toolset: closest, warnings };
}
/** Turn `server_version_num` (e.g. 170002, 90600) into a major version. */
export function majorFromVersionNum(versionNum: number): number {
  return Math.floor(versionNum / 10000);
}
