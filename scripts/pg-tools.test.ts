import assert from "node:assert/strict";
import {
  ConnectionStringError,
  describeConnectionError,
  formatBytes,
  isValidDbName,
  maskConnectionString,
  quoteIdent,
  splitPassword,
  withDatabase,
} from "../src/utils.js";
import {
  discoverToolsets,
  majorFromVersionNum,
  PgToolsError,
  selectToolset,
  type PgToolset,
} from "../src/lib/pg-tools.js";

// withDatabase swaps only the database, keeping credentials and options.
assert.equal(
  withDatabase("postgresql://u:p@h:5432/one?sslmode=require", "two"),
  "postgresql://u:p@h:5432/two?sslmode=require"
);
assert.equal(
  withDatabase("postgres://h/one", "with space"),
  "postgres://h/with%20space"
);

// A password with URL-significant characters survives the round trip.
const split = splitPassword("postgresql://user:p%40ss%3Aword@host:5432/db");
assert.equal(split.password, "p@ss:word");
assert(!split.connectionString.includes("p%40ss"));
assert(split.connectionString.startsWith("postgresql://user@host:5432/db"));

assert.equal(splitPassword("postgresql://user@host/db").password, undefined);

assert.throws(
  () => withDatabase("mysql://host/db", "other"),
  ConnectionStringError
);
assert.throws(
  () => withDatabase("host=localhost dbname=app", "other"),
  ConnectionStringError
);

assert.equal(
  maskConnectionString("postgresql://u:secret@h/db").includes("secret"),
  false
);

assert.equal(quoteIdent('we"ird'), '"we""ird"');

assert.equal(isValidDbName(""), "Database name cannot be empty");
assert.equal(typeof isValidDbName("template0"), "string");
assert.equal(isValidDbName("app_copy"), undefined);
assert.equal(typeof isValidDbName("x".repeat(64)), "string");

assert.equal(formatBytes(0), "0 B");
assert.equal(formatBytes(1536), "1.5 KB");

// The driver's own wording for a missing password describes its internals,
// not the problem, so it gets translated.
assert.match(
  describeConnectionError(
    new Error("SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string")
  ),
  /asked for a password but the connection string has none/
);

const authError = Object.assign(new Error("whatever"), { code: "28P01" });
assert.match(describeConnectionError(authError), /authentication failed/);

const refused = Object.assign(new Error("connect ECONNREFUSED"), {
  code: "ECONNREFUSED",
});
assert.match(describeConnectionError(refused), /server is running/);

const noDb = Object.assign(new Error('database "nope" does not exist'), {
  code: "3D000",
});
assert.match(describeConnectionError(noDb), /database that exists/);

// Anything unrecognised passes through unchanged rather than being swallowed.
assert.equal(describeConnectionError(new Error("something odd")), "something odd");

assert.equal(majorFromVersionNum(170002), 17);
assert.equal(majorFromVersionNum(90600), 9);

const set = (major: number): PgToolset => ({
  major,
  pgDump: { path: `/fake/${major}/pg_dump`, version: `${major}.0`, major },
  pgRestore: { path: `/fake/${major}/pg_restore`, version: `${major}.0`, major },
});

// Newest first, matching discoverToolsets' ordering.
const installed = [set(17), set(16), set(15)];

// Matching servers get the exactly matching client, with nothing to warn about.
let picked = selectToolset(installed, 16, 16);
assert.equal(picked.toolset.major, 16);
assert.deepEqual(picked.warnings, []);

// A 15 target must not be handed the 17 client even though 17 can read a 15
// source: the newest client the target still understands wins.
picked = selectToolset(installed, 15, 15);
assert.equal(picked.toolset.major, 15);
assert.deepEqual(picked.warnings, []);

// Reading 16 and writing 17 is fine on the 16 client.
picked = selectToolset(installed, 16, 17);
assert.equal(picked.toolset.major, 17);
assert.deepEqual(picked.warnings, []);

// Only a client newer than the target exists: usable, but the user is told.
picked = selectToolset([set(17)], 16, 16);
assert.equal(picked.toolset.major, 17);
assert.equal(picked.warnings.length, 1);
assert.match(picked.warnings[0], /does not recognise/);

// Restoring to an older major than the source is warned about separately.
picked = selectToolset([set(17)], 17, 16);
assert.equal(picked.warnings.length, 1);
assert.match(picked.warnings[0], /older major version/);

// No client new enough to read the source is a hard stop.
assert.throws(() => selectToolset([set(15)], 17, 17), PgToolsError);

// Discovery has to find real, paired binaries on this machine.
const toolsets = await discoverToolsets();
assert(toolsets.length > 0);
assert(toolsets[0].pgDump.major === toolsets[0].pgRestore.major);
// Sorted newest first.
assert.deepEqual(
  toolsets.map((t) => t.major),
  [...toolsets.map((t) => t.major)].sort((a, b) => b - a)
);

console.log(
  `pg-tools.test.ts passed (found pg client major(s): ${toolsets
    .map((t) => t.major)
    .join(", ")})`
);
