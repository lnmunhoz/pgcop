import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "pgcop-config-"));
process.env.HOME = home;

try {
  const config = await import("../src/lib/config.js");
  const configDir = join(home, ".pgcop");
  const configFile = join(configDir, "config.json");

  await mkdir(configDir, { recursive: true });
  await writeFile(
    configFile,
    JSON.stringify({
      hosts: [
        {
          name: "localhost",
          kind: "inline",
          connectionString: "postgresql://postgres@localhost:5432/postgres",
        },
      ],
    }) + "\n",
    "utf-8"
  );

  assert.deepEqual((await config.loadConfig()).templates, []);

  const template = {
    name: "prod to staging",
    sourceHost: "production",
    targetHost: "staging",
    sourceDatabase: "app",
    targetDatabase: "app_copy",
    schemas: ["public"],
    tables: ["public.users", "public.orders"],
  };

  await config.addTemplate(template);
  assert.deepEqual(await config.loadConfig(), {
    hosts: [
      {
        name: "localhost",
        kind: "inline",
        connectionString: "postgresql://postgres@localhost:5432/postgres",
      },
    ],
    templates: [template],
  });

  await config.renameTemplate("prod to staging", "daily refresh");
  assert.equal((await config.loadConfig()).templates[0]?.name, "daily refresh");

  await config.removeTemplate("daily refresh");
  assert.deepEqual((await config.loadConfig()).templates, []);

  // A whole-database template carries no scope keys at all.
  await config.addTemplate({
    name: "whole db",
    sourceHost: "production",
    targetHost: "staging",
    sourceDatabase: "app",
    targetDatabase: "app_copy",
  });
  const wholeDb = (await config.loadConfig()).templates[0];
  assert.equal(wholeDb?.schemas, undefined);
  assert.equal(wholeDb?.tables, undefined);

  // Credential-backed hosts must never leak their secret into the config file.
  await config.addHost({
    name: "production",
    kind: "credential",
    credential: {
      store: "keychain",
      id: "00000000-0000-0000-0000-000000000000",
    },
  });
  const raw = await readFile(configFile, "utf-8");
  assert(!raw.includes("secret"));
  assert(raw.includes("00000000-0000-0000-0000-000000000000"));

  console.log("config.test.ts passed");
} finally {
  await rm(home, { recursive: true, force: true });
}
