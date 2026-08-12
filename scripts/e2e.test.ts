/**
 * End-to-end copy against a live PostgreSQL server.
 *
 * Set PGCOP_E2E_URL to point at a server you do not mind writing to. The
 * script creates and drops databases prefixed "pgcop_e2e_" and nothing else.
 */
import assert from "node:assert/strict";
import {
  connect,
  copyDatabase,
  createDatabase,
  dropDatabase,
  ensureSchemas,
  getServerMajor,
  listSchemas,
  listTables,
  listUserDatabases,
} from "../src/copy-database.js";
import { discoverToolsets, selectToolset } from "../src/lib/pg-tools.js";
import { withDatabase } from "../src/utils.js";

const BASE_URL =
  process.env.PGCOP_E2E_URL ??
  "postgresql://postgres:postgres@localhost:5432/postgres";

const SRC = "pgcop_e2e_src";
const DST = "pgcop_e2e_dst";

const SEED = `
  CREATE TYPE public.order_status AS ENUM ('pending', 'shipped');

  CREATE TABLE public.users (
    id         serial PRIMARY KEY,
    email      text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE public.orders (
    id      serial PRIMARY KEY,
    user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    amount  numeric(10,2) NOT NULL,
    status  public.order_status NOT NULL DEFAULT 'pending'
  );

  CREATE INDEX orders_user_id_idx ON public.orders (user_id);

  CREATE VIEW public.order_totals AS
    SELECT u.email, sum(o.amount) AS total
      FROM public.users u JOIN public.orders o ON o.user_id = u.id
     GROUP BY u.email;

  CREATE SCHEMA analytics;
  CREATE TABLE analytics.events (
    id   bigserial PRIMARY KEY,
    name text NOT NULL
  );

  INSERT INTO public.users (email) VALUES ('alice@example.com'), ('bob@example.com');
  INSERT INTO public.orders (user_id, amount, status)
       VALUES (1, 10.50, 'pending'), (2, 99.99, 'shipped');
  INSERT INTO analytics.events (name) VALUES ('signup'), ('purchase'), ('refund');
`;

const toolsets = await discoverToolsets();

const admin = await connect(BASE_URL);
const serverMajor = await getServerMajor(admin);
const { toolset: tools, warnings: versionWarnings } = selectToolset(
  toolsets,
  serverMajor,
  serverMajor
);

for (const warning of versionWarnings) {
  console.warn(`warning: ${warning}`);
}

console.log(
  `server PostgreSQL ${serverMajor}, pg_dump ${tools.major} (${tools.pgDump.path})`
);

// When the client is newer than the server, the restore legitimately reports
// skipped session settings; those must be surfaced, not treated as failures.
const expectBenignWarnings = tools.major > serverMajor;

function assertCopyClean(
  label: string,
  result: { ignoredErrors: number; warnings: string[] }
): void {
  if (expectBenignWarnings) {
    assert(
      result.warnings.every((w) => w.includes("does not recognise")),
      `${label}: unexpected warnings ${result.warnings.join(" | ")}`
    );
  } else {
    assert.deepEqual(
      result.warnings,
      [],
      `${label}: unexpected warnings ${result.warnings.join(" | ")}`
    );
    assert.equal(result.ignoredErrors, 0, `${label}: restore reported errors`);
  }
}

async function reset(): Promise<void> {
  await dropDatabase(admin, DST);
  await dropDatabase(admin, SRC);
}

try {
  await reset();

  await createDatabase(admin, SRC);
  const src = await connect(withDatabase(BASE_URL, SRC));
  await src.query(SEED);

  // Catalog helpers see what was just created.
  const schemas = (await listSchemas(src)).map((s) => s.name).sort();
  assert.deepEqual(schemas, ["analytics", "public"]);

  const tables = (await listTables(src)).map((t) => t.qualified).sort();
  assert.deepEqual(tables, [
    "analytics.events",
    "public.orders",
    "public.users",
  ]);
  // A view is not a table and must not be offered for table-level selection.
  assert(!tables.includes("public.order_totals"));

  await src.end();

  // ---- 1. whole database ----------------------------------------------
  await createDatabase(admin, DST);
  const whole = await copyDatabase({
    tools,
    sourceUrl: withDatabase(BASE_URL, SRC),
    targetUrl: withDatabase(BASE_URL, DST),
    clean: false,
  });

  assertCopyClean("whole database", whole);
  assert.equal(whole.tables, 3, `expected 3 tables dumped, got ${whole.tables}`);

  const dst = await connect(withDatabase(BASE_URL, DST));

  assert.equal(
    (await dst.query("SELECT count(*) FROM public.users")).rows[0].count,
    "2"
  );
  assert.equal(
    (await dst.query("SELECT count(*) FROM public.orders")).rows[0].count,
    "2"
  );
  assert.equal(
    (await dst.query("SELECT count(*) FROM analytics.events")).rows[0].count,
    "3"
  );

  // Numeric precision survives the round trip.
  assert.equal(
    (await dst.query("SELECT amount::text FROM public.orders ORDER BY id"))
      .rows[0].amount,
    "10.50"
  );

  // The view came across and still resolves.
  assert.equal(
    (await dst.query("SELECT count(*) FROM public.order_totals")).rows[0].count,
    "2"
  );

  // The enum type exists with both labels.
  assert.equal(
    (
      await dst.query(
        "SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'order_status'"
      )
    ).rows[0].count,
    "2"
  );

  // The foreign key came across and is enforced.
  await assert.rejects(
    () =>
      dst.query("INSERT INTO public.orders (user_id, amount) VALUES (999, 1)"),
    /violates foreign key constraint/
  );

  // The secondary index exists.
  assert.equal(
    (
      await dst.query(
        "SELECT count(*) FROM pg_indexes WHERE indexname = 'orders_user_id_idx'"
      )
    ).rows[0].count,
    "1"
  );

  // The sequence is positioned past the copied rows, so inserts do not collide.
  const inserted = await dst.query(
    "INSERT INTO public.users (email) VALUES ('carol@example.com') RETURNING id"
  );
  assert.equal(inserted.rows[0].id, 3);

  await dst.end();

  // ---- 2. selected schema ---------------------------------------------
  await dropDatabase(admin, DST);
  await createDatabase(admin, DST);

  const schemaOnly = await copyDatabase({
    tools,
    sourceUrl: withDatabase(BASE_URL, SRC),
    targetUrl: withDatabase(BASE_URL, DST),
    schemas: ["analytics"],
    clean: false,
  });

  assertCopyClean("selected schema", schemaOnly);
  assert.equal(schemaOnly.tables, 1);

  const schemaDst = await connect(withDatabase(BASE_URL, DST));
  assert.equal(
    (await schemaDst.query("SELECT count(*) FROM analytics.events")).rows[0]
      .count,
    "3"
  );
  // public.users was outside the scope and must not exist.
  assert.equal(
    (
      await schemaDst.query(
        "SELECT to_regclass('public.users') IS NULL AS missing"
      )
    ).rows[0].missing,
    true
  );
  await schemaDst.end();

  // ---- 3. selected tables into a non-public schema ---------------------
  await dropDatabase(admin, DST);
  await createDatabase(admin, DST);

  const tableTarget = await connect(withDatabase(BASE_URL, DST));
  await ensureSchemas(tableTarget, ["analytics"]);
  await tableTarget.end();

  const tablesOnly = await copyDatabase({
    tools,
    sourceUrl: withDatabase(BASE_URL, SRC),
    targetUrl: withDatabase(BASE_URL, DST),
    schemas: ["analytics"],
    tables: ["analytics.events"],
    clean: false,
  });

  assertCopyClean("selected tables", tablesOnly);
  assert.equal(tablesOnly.tables, 1);

  const tableDst = await connect(withDatabase(BASE_URL, DST));
  assert.equal(
    (await tableDst.query("SELECT count(*) FROM analytics.events")).rows[0]
      .count,
    "3"
  );

  // ---- 4. re-copying the same tables with clean: true is idempotent ----
  const again = await copyDatabase({
    tools,
    sourceUrl: withDatabase(BASE_URL, SRC),
    targetUrl: withDatabase(BASE_URL, DST),
    schemas: ["analytics"],
    tables: ["analytics.events"],
    clean: true,
  });

  assertCopyClean("clean re-copy", again);
  assert.equal(
    (await tableDst.query("SELECT count(*) FROM analytics.events")).rows[0]
      .count,
    "3",
    "clean re-copy should replace rows, not append them"
  );
  await tableDst.end();

  // ---- 5. a failing copy surfaces as a thrown error --------------------
  await assert.rejects(
    () =>
      copyDatabase({
        tools,
        sourceUrl: withDatabase(BASE_URL, "pgcop_e2e_does_not_exist"),
        targetUrl: withDatabase(BASE_URL, DST),
        clean: false,
      }),
    /pg_dump failed/
  );

  // listUserDatabases sees both throwaway databases and no templates.
  const dbNames = (await listUserDatabases(admin)).map((db) => db.name);
  assert(dbNames.includes(SRC));
  assert(dbNames.includes(DST));
  assert(!dbNames.includes("template0"));
  assert(!dbNames.includes("template1"));

  console.log("e2e.test.ts passed (5 scenarios)");
} finally {
  await reset();
  await admin.end();
}
