/**
 * Round-trips a connection string through the real credential store and
 * proves the secret never reaches disk.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const realHome = homedir();
const home = await mkdtemp(join(tmpdir(), "pgcop-keychain-"));

// config.ts resolves ~/.pgcop once, at import time, so the temp HOME only has
// to be in place for that import. It must be restored immediately afterwards:
// macOS finds the login keychain through HOME, and a temp one has none.
process.env.HOME = home;
const config = await import("../src/lib/config.js");
process.env.HOME = realHome;

const { createCredentialRef, getDefaultCredentialStore, isCredentialRef } =
  await import("../src/lib/credentials/index.js");

const SECRET = "postgresql://u:s3cr3t-test@example.com:5432/app";

const store = getDefaultCredentialStore();
const ref = createCredentialRef();

assert.equal(store.name, "keychain");
assert(isCredentialRef(ref));
assert.equal(ref.store, "keychain");

try {
  await store.set(ref, SECRET);

  // The value comes back byte for byte.
  assert.equal(await store.get(ref), SECRET);

  // Saving the host writes only a reference to the keychain item.
  await config.addHost({
    name: "production",
    kind: "credential",
    credential: ref,
  });

  const raw = await readFile(join(home, ".pgcop", "config.json"), "utf-8");
  assert(!raw.includes("s3cr3t-test"), "password leaked into config.json");
  assert(!raw.includes(SECRET), "connection string leaked into config.json");
  assert(raw.includes(ref.id), "config.json should reference the keychain item");
  assert(raw.includes('"store": "keychain"'));

  // Reading the host back resolves through the keychain, not the file.
  const saved = (await config.loadConfig()).hosts.find(
    (h) => h.name === "production"
  );
  assert(saved && config.isCredentialHost(saved));
  assert.equal(saved.connectionString, undefined);
  assert.equal(await store.get(saved.credential), SECRET);

  // Deleting removes it: a later read finds nothing.
  await store.delete(ref);
  assert.equal(await store.get(ref), undefined);

  console.log("keychain.test.ts passed (macOS Keychain round trip)");
} finally {
  await store.delete(ref).catch(() => undefined);
  await rm(home, { recursive: true, force: true });
}
