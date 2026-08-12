// Databases that can never be a copy source or target.
export const SYSTEM_DBS = new Set(["template0", "template1"]);

// Schemas that belong to the server, not the user's data.
export const SYSTEM_SCHEMAS = new Set([
  "pg_catalog",
  "information_schema",
  "pg_toast",
]);

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function isValidDbName(name: string): string | undefined {
  if (!name) return "Database name cannot be empty";
  // Postgres truncates identifiers at 63 bytes, so anything longer is a
  // silently different database than the one the user typed.
  if (Buffer.byteLength(name, "utf8") > 63)
    return "Database name must be 63 bytes or fewer";
  if (name.includes('"')) return 'Database name cannot contain "';
  if (SYSTEM_DBS.has(name)) return `Cannot use system database name "${name}"`;
  return undefined;
}

/** Quote an identifier for use in DDL we build ourselves. */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export class ConnectionStringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionStringError";
  }
}

function parseUrl(connectionString: string): URL {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new ConnectionStringError(
      "Connection string must be a postgresql:// URL (key=value conninfo is not supported)."
    );
  }

  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new ConnectionStringError(
      `Connection string must start with postgresql:// or postgres:// (got "${url.protocol}//").`
    );
  }

  return url;
}

/** The database a connection string points at, if it names one. */
export function getDatabaseName(connectionString: string): string | undefined {
  const path = parseUrl(connectionString).pathname.slice(1);
  return path ? decodeURIComponent(path) : undefined;
}

/** Same server, different database. */
export function withDatabase(connectionString: string, dbName: string): string {
  const url = parseUrl(connectionString);
  url.pathname = `/${encodeURIComponent(dbName)}`;
  return url.toString();
}

/**
 * Split the password out of a connection string so it can travel in
 * PGPASSWORD instead of argv, where any user on the box could read it
 * out of `ps`.
 */
export function splitPassword(connectionString: string): {
  connectionString: string;
  password?: string;
} {
  const url = parseUrl(connectionString);
  if (!url.password) {
    return { connectionString: url.toString() };
  }

  const password = decodeURIComponent(url.password);
  url.password = "";
  return { connectionString: url.toString(), password };
}

export function maskConnectionString(cs: string): string {
  try {
    const url = new URL(cs);
    if (url.password) {
      url.password = "***";
    }
    return url.toString();
  } catch {
    return cs.replace(/:([^@/]+)@/, ":***@");
  }
}

/**
 * Turn a driver-level connection failure into something that says what to do
 * about it. node-postgres reports a missing password as "client password must
 * be a string", which describes its own internals rather than the problem.
 */
export function describeConnectionError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string } | undefined)?.code;

  if (/password must be a string/i.test(message)) {
    return "the server asked for a password but the connection string has none. Add it: postgresql://user:password@host:5432/database";
  }

  if (code === "28P01" || /password authentication failed/i.test(message)) {
    return "password authentication failed. Check the user and password in the connection string.";
  }

  if (code === "3D000" || /database ".*" does not exist/i.test(message)) {
    return `${message}. Point the connection string at a database that exists, such as "postgres".`;
  }

  if (code === "ECONNREFUSED" || /ECONNREFUSED/.test(message)) {
    return "connection refused. Check the host and port, and that the server is running.";
  }

  if (code === "ENOTFOUND" || /ENOTFOUND/.test(message)) {
    return "host not found. Check the hostname in the connection string.";
  }

  if (code === "ETIMEDOUT" || /timeout/i.test(message)) {
    return "the connection timed out. Check the host, port, and any firewall or VPN in between.";
  }

  if (/self.signed certificate|SSL|certificate/i.test(message)) {
    return `${message}. If the server uses a self-signed certificate, add ?sslmode=require to the connection string.`;
  }

  return message;
}

/** "public.users" for display and for pg_dump's -t argument. */
export function qualify(schema: string, table: string): string {
  return `${schema}.${table}`;
}
