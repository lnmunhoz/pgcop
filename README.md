<h1 align="center">pgcop</h1>

<p align="center">Interactive CLI tool for copying PostgreSQL databases.</p>

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/lnmunhoz/pgcop/main/install.sh | sh
```

Requires Node.js 18+ and the PostgreSQL client tools (`pg_dump` and
`pg_restore`). On macOS:

```sh
brew install libpq && brew link --force libpq
```

pgcop also finds client tools installed by Postgres.app or `postgresql@NN`
formulae, so they do not have to be on your `PATH`.

## Usage

```sh
pgcop
```

Check the installed version:

```sh
pgcop --version
```

Features:
- Copy entire databases, selected schemas, or selected tables
- Copy on the same host or across different hosts
- Pick an existing target database or create a new one
- Save, rename, and delete named connections
- Save, rename, delete, and rerun copy templates
- Stores saved connection secrets in macOS Keychain
- Keeps only non-secret connection metadata in `~/.pgcop/config.json`
- Supports the `DATABASE_URL` environment variable (takes priority over saved hosts)
- Copies schema, indexes, constraints, sequences, views, and types along with data
- Picks a `pg_dump` version matching your servers, and says so when it cannot
- Confirmation before dropping an existing database, with a non-destructive alternative
- Table-level progress indicator

## How it works

pgcop streams `pg_dump --format=custom` straight into `pg_restore`, so nothing
touches the disk and the copy gets full schema fidelity: constraints, indexes,
sequences, views, enums, and functions all come across, not just rows.

Connection passwords are passed to those tools through `PGPASSWORD` rather than
the command line, so they never appear in `ps` output.

Objects are restored without their original ownership and grants
(`--no-owner --no-acl`), because the roles that own them on the source
generally do not exist on the target.

### Version matching

`pg_dump` must be at least as new as the server it reads. It should also be no
newer than the server it writes to: PostgreSQL 17's `pg_dump`, for example,
emits `SET transaction_timeout`, which a PostgreSQL 16 server rejects.

pgcop inspects both servers and picks the newest installed client the target
still understands. When no installed client fits, it says which one to install
and continues anyway, reporting any settings the target skipped.

### Limitations

- Connection strings must be URLs (`postgresql://...`). The `key=value`
  conninfo form is not supported.
- Selecting individual tables copies those tables and their own indexes and
  constraints. Database-wide objects (extensions, and functions outside the
  selected scope) come across only when copying whole schemas or the whole
  database.
- Roles and tablespaces are never copied; they live outside the database.

## Where credentials are stored

Connection strings are secrets, so they are never written to disk. Saving a
connection puts the whole string in the macOS Keychain under the service
`pgcop`, and `~/.pgcop/config.json` keeps only a reference to it:

```json
{
  "hosts": [
    {
      "name": "production",
      "kind": "credential",
      "credential": { "store": "keychain", "id": "9f1c…" }
    }
  ]
}
```

If a write to the Keychain fails, the config entry is rolled back, so you
never end up with a saved host pointing at a credential that is not there.

Connections saved by an older version as plaintext are detected on startup and
pgcop offers to migrate them into the Keychain.

To remove saved secrets, open Keychain Access and delete items created by
`pgcop`.

## Development

Set up a checkout, including the PostgreSQL client tools:

```sh
./scripts/setup.sh
```

It checks Node.js and pnpm, installs `pg_dump`/`pg_restore` if they are
missing, and runs `pnpm install`. Nothing is installed without asking first.

```sh
./scripts/setup.sh --check                   # report only, change nothing
./scripts/setup.sh --pg 16                   # also ensure a v16 client
./scripts/setup.sh --server "$DATABASE_URL"  # match the client to that server
./scripts/setup.sh --yes                     # no prompts, for CI
```

Or by hand:

```sh
pnpm install
pnpm start
```

Unit tests need nothing running:

```sh
pnpm test
```

The end-to-end test creates and drops databases prefixed `pgcop_e2e_` on a
live server:

```sh
PGCOP_E2E_URL="postgresql://postgres:postgres@localhost:5432/postgres" pnpm test:e2e
```

## Build

```sh
pnpm run build
node dist/index.js
```

## Uninstall

```sh
rm -rf ~/.pgcop ~/.pgcop-cli && rm /usr/local/bin/pgcop
```

To remove saved secrets from Keychain, open Keychain Access and delete items
created by `pgcop`.
