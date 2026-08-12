import { spawn } from "node:child_process";
import pg from "pg";
import { majorFromVersionNum, type PgToolset } from "./lib/pg-tools.js";
import { quoteIdent, splitPassword, SYSTEM_DBS } from "./utils.js";

const { Client } = pg;

export interface DatabaseInfo {
  name: string;
  sizeOnDisk: number;
}

export interface SchemaInfo {
  name: string;
  tableCount: number;
}

export interface TableInfo {
  schema: string;
  name: string;
  qualified: string;
  size: number;
}

export interface CopyResult {
  tables: number;
  ignoredErrors: number;
  warnings: string[];
}

export interface CopyOptions {
  tools: PgToolset;
  sourceUrl: string;
  targetUrl: string;
  /** Restrict to these schemas (pg_dump -n). */
  schemas?: string[];
  /** Restrict to these "schema.table" names (pg_dump -t). */
  tables?: string[];
  /** Drop each object before recreating it (pg_restore --clean --if-exists). */
  clean: boolean;
  onProgress?: (message: string) => void;
}

export async function connect(connectionString: string): Promise<pg.Client> {
  const client = new Client({ connectionString });
  await client.connect();
  return client;
}

export async function getServerMajor(client: pg.Client): Promise<number> {
  const result = await client.query<{ server_version_num: string }>(
    "SHOW server_version_num"
  );
  return majorFromVersionNum(Number(result.rows[0].server_version_num));
}

export async function listUserDatabases(
  client: pg.Client
): Promise<DatabaseInfo[]> {
  // datallowconn filters out template0, which cannot be connected to at all.
  const result = await client.query<{ name: string; size: string | null }>(
    `SELECT d.datname AS name,
            CASE WHEN has_database_privilege(d.datname, 'CONNECT')
                 THEN pg_database_size(d.datname)::text
                 ELSE NULL END AS size
       FROM pg_database d
      WHERE d.datistemplate = false
        AND d.datallowconn = true
      ORDER BY d.datname`
  );

  return result.rows
    .filter((row) => !SYSTEM_DBS.has(row.name))
    .map((row) => ({ name: row.name, sizeOnDisk: Number(row.size ?? 0) }));
}

export async function listSchemas(client: pg.Client): Promise<SchemaInfo[]> {
  const result = await client.query<{ name: string; table_count: string }>(
    `SELECT n.nspname AS name,
            count(c.oid) FILTER (WHERE c.relkind IN ('r', 'p')) AS table_count
       FROM pg_namespace n
       LEFT JOIN pg_class c ON c.relnamespace = n.oid
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\\_toast%'
        AND n.nspname NOT LIKE 'pg\\_temp%'
      GROUP BY n.nspname
      ORDER BY n.nspname`
  );

  return result.rows.map((row) => ({
    name: row.name,
    tableCount: Number(row.table_count),
  }));
}

export async function listTables(
  client: pg.Client,
  schemas?: string[]
): Promise<TableInfo[]> {
  // relkind 'r' = ordinary table, 'p' = partitioned table. Individual
  // partitions come along with their parent, so they are not listed
  // separately.
  const result = await client.query<{
    schema: string;
    name: string;
    size: string;
  }>(
    `SELECT n.nspname AS schema,
            c.relname AS name,
            pg_total_relation_size(c.oid)::text AS size
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND c.relispartition = false
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\\_toast%'
        AND n.nspname NOT LIKE 'pg\\_temp%'
        AND ($1::text[] IS NULL OR n.nspname = ANY($1::text[]))
      ORDER BY n.nspname, c.relname`,
    [schemas && schemas.length > 0 ? schemas : null]
  );

  return result.rows.map((row) => ({
    schema: row.schema,
    name: row.name,
    qualified: `${row.schema}.${row.name}`,
    size: Number(row.size),
  }));
}

export async function databaseExists(
  client: pg.Client,
  name: string
): Promise<boolean> {
  const result = await client.query(
    "SELECT 1 FROM pg_database WHERE datname = $1",
    [name]
  );
  return result.rowCount === 1;
}

export async function createDatabase(
  client: pg.Client,
  name: string
): Promise<void> {
  // CREATE DATABASE takes no bind parameters, so the name has to be quoted in.
  await client.query(`CREATE DATABASE ${quoteIdent(name)}`);
}

export async function dropDatabase(
  client: pg.Client,
  name: string
): Promise<void> {
  // Postgres refuses to drop a database with live connections, and one stale
  // pooler session is enough to block it.
  await client.query(
    `SELECT pg_terminate_backend(pid)
       FROM pg_stat_activity
      WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [name]
  );
  await client.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)}`);
}

/**
 * Selected tables are dumped without their CREATE SCHEMA statements, so a
 * non-public schema has to exist on the target before the restore runs.
 */
export async function ensureSchemas(
  client: pg.Client,
  schemas: string[]
): Promise<void> {
  for (const schema of schemas) {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`);
  }
}

function toolEnv(password?: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Keep pg_dump's progress messages in English so the parser below works
    // regardless of the user's locale.
    LC_ALL: "C",
    ...(password ? { PGPASSWORD: password } : {}),
  };
}

// Counted from pg_restore rather than pg_dump: it reports what actually
// landed on the target, and pg_dump's own per-table lines vary by version.
const RESTORING_TABLE = /processing data for table "([^"]+)"/;
const IGNORED_ERRORS = /errors ignored on restore: (\d+)/;
const RESTORE_ERROR = /^pg_restore: error: /;
const UNKNOWN_GUC = /unrecognized configuration parameter "([^"]+)"/;

/**
 * A pg_dump newer than the target server emits session settings the target
 * has never heard of (PostgreSQL 17 writes `SET transaction_timeout`, which
 * 16 rejects). Those failures change nothing about the copied data, so they
 * are reported but not treated as a failed restore. Any other error is real.
 */
function classifyRestoreErrors(stderr: string[]): {
  benign: string[];
  real: string[];
} {
  const benign: string[] = [];
  const real: string[] = [];

  for (let i = 0; i < stderr.length; i++) {
    const line = stderr[i];
    if (!RESTORE_ERROR.test(line)) continue;

    const guc = line.match(UNKNOWN_GUC);
    const command = stderr[i + 1] ?? "";
    // Only a bare `SET <that same parameter>` is safe to wave through.
    const isHarmlessSet =
      guc !== null &&
      new RegExp(`^\\s*Command was:\\s*SET\\s+${guc[1]}\\s*=`).test(command);

    if (isHarmlessSet) {
      benign.push(line);
    } else {
      real.push(line);
    }
  }

  return { benign, real };
}

export async function copyDatabase({
  tools,
  sourceUrl,
  targetUrl,
  schemas,
  tables,
  clean,
  onProgress,
}: CopyOptions): Promise<CopyResult> {
  const source = splitPassword(sourceUrl);
  const target = splitPassword(targetUrl);

  const dumpArgs = [
    "--format=custom",
    "--no-owner",
    "--no-acl",
    "--verbose",
    `--dbname=${source.connectionString}`,
  ];

  for (const schema of schemas ?? []) {
    dumpArgs.push(`--schema=${schema}`);
  }
  for (const table of tables ?? []) {
    dumpArgs.push(`--table=${table}`);
  }

  const restoreArgs = [
    "--no-owner",
    "--no-acl",
    "--verbose",
    `--dbname=${target.connectionString}`,
  ];

  if (clean) {
    restoreArgs.push("--clean", "--if-exists");
  }

  const dump = spawn(tools.pgDump.path, dumpArgs, {
    env: toolEnv(source.password),
    stdio: ["ignore", "pipe", "pipe"],
  });

  const restore = spawn(tools.pgRestore.path, restoreArgs, {
    env: toolEnv(target.password),
    stdio: ["pipe", "ignore", "pipe"],
  });

  dump.stdout.pipe(restore.stdin);

  // If pg_restore dies first, pg_dump gets EPIPE. That is a consequence of
  // the real failure, not a separate one, so it must not crash the process
  // and mask the actual error.
  dump.stdout.on("error", () => undefined);
  restore.stdin.on("error", () => undefined);

  let tableCount = 0;
  let ignoredErrors = 0;
  const dumpStderr: string[] = [];
  const restoreStderr: string[] = [];

  const collect = (
    stream: NodeJS.ReadableStream,
    sink: string[],
    onLine: (line: string) => void
  ): void => {
    let buffer = "";
    stream.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        sink.push(line);
        onLine(line);
      }
    });
  };

  collect(dump.stderr, dumpStderr, () => undefined);

  collect(restore.stderr, restoreStderr, (line) => {
    const table = line.match(RESTORING_TABLE);
    if (table) {
      tableCount += 1;
      onProgress?.(`Copying ${table[1]} (${tableCount})`);
    }

    const ignored = line.match(IGNORED_ERRORS);
    if (ignored) {
      ignoredErrors = Number(ignored[1]);
    }
  });

  const [dumpCode, restoreCode] = await Promise.all([
    exitCode(dump),
    exitCode(restore),
  ]);

  if (dumpCode !== 0) {
    throw new Error(`pg_dump failed (exit ${dumpCode}):\n${tail(dumpStderr)}`);
  }

  const { benign, real } = classifyRestoreErrors(restoreStderr);

  if (real.length > 0) {
    throw new Error(
      `pg_restore reported ${real.length} error(s), so the copy is incomplete:\n${tail(
        real,
        10
      )}`
    );
  }

  // pg_restore counts its own ignored errors. If that count is higher than
  // what was classified, something failed that this code does not understand,
  // and calling the copy successful would be a lie.
  if (ignoredErrors > benign.length) {
    throw new Error(
      `pg_restore ignored ${ignoredErrors} error(s), so the copy may be incomplete:\n${tail(
        restoreStderr
      )}`
    );
  }

  if (restoreCode !== 0 && benign.length === 0) {
    throw new Error(
      `pg_restore failed (exit ${restoreCode}):\n${tail(restoreStderr)}`
    );
  }

  const warnings =
    benign.length > 0
      ? [
          `pg_restore skipped ${benign.length} session setting(s) the target server does not recognise. ` +
            `The copied data is unaffected:\n${benign.join("\n")}`,
        ]
      : [];

  return { tables: tableCount, ignoredErrors, warnings };
}

function exitCode(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}

function tail(lines: string[], count = 15): string {
  const relevant = lines.filter((line) => line.trim() !== "");
  return relevant.slice(-count).join("\n") || "(no output)";
}
