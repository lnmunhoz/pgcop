#!/usr/bin/env bash
#
# Install everything pgcop needs to run from a source checkout:
#   - Node.js 18+            (checked, not installed: version managers vary too much)
#   - pnpm                   (via corepack)
#   - pg_dump / pg_restore   (installed if missing)
#   - project dependencies   (pnpm install)
#
# Nothing is installed without saying so first. Run with --check to see what
# is missing and change nothing.
set -euo pipefail

cd "$(dirname "$0")/.."

ASSUME_YES=0
CHECK_ONLY=0
WANTED_MAJOR=""
SERVER_URL="${DATABASE_URL:-}"

MIN_NODE_MAJOR=18

usage() {
  cat <<'EOF'
Usage: scripts/setup.sh [options]

Options:
  -y, --yes             Install without prompting.
      --check           Report what is missing and install nothing.
      --pg MAJOR        Ensure a PostgreSQL client of this major version
                        (e.g. --pg 16). pg_dump must be no newer than the
                        server you copy into.
      --server URL      Read the wanted major from a live server instead.
                        Defaults to $DATABASE_URL when set.
  -h, --help            Show this help.

Examples:
  scripts/setup.sh
  scripts/setup.sh --pg 16 --yes
  scripts/setup.sh --server postgresql://postgres:postgres@localhost:5432/postgres
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes)   ASSUME_YES=1 ;;
    --check)    CHECK_ONLY=1 ;;
    --pg)       WANTED_MAJOR="${2:-}"; shift ;;
    --server)   SERVER_URL="${2:-}"; shift ;;
    -h|--help)  usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [ -n "$WANTED_MAJOR" ] && ! [[ "$WANTED_MAJOR" =~ ^[0-9]+$ ]]; then
  echo "--pg expects a major version number, got: $WANTED_MAJOR" >&2
  exit 2
fi

# ---------------------------------------------------------------- output ---

if [ -t 1 ]; then
  BOLD=$'\033[1m'; RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; RESET=$'\033[0m'
else
  BOLD=""; RED=""; GREEN=""; YELLOW=""; RESET=""
fi

step() { printf '\n%s==> %s%s\n' "$BOLD" "$1" "$RESET"; }
ok()   { printf '  %sok%s    %s\n' "$GREEN" "$RESET" "$1"; }
warn() { printf '  %swarn%s  %s\n' "$YELLOW" "$RESET" "$1"; }
fail() { printf '  %sfail%s  %s\n' "$RED" "$RESET" "$1"; }

MISSING=0
note_missing() { MISSING=$((MISSING + 1)); }

# Ask before changing the machine. --check never installs, --yes never asks.
confirm() {
  local prompt="$1"
  if [ "$CHECK_ONLY" = 1 ]; then
    return 1
  fi
  if [ "$ASSUME_YES" = 1 ]; then
    return 0
  fi
  if [ ! -t 0 ]; then
    warn "not a terminal and --yes was not given; skipping"
    return 1
  fi
  local reply
  read -r -p "  $prompt [y/N] " reply
  [[ "$reply" =~ ^[Yy]$ ]]
}

# ------------------------------------------------------- package managers ---

PLATFORM="$(uname -s)"
PKG=""

case "$PLATFORM" in
  Darwin)
    if command -v brew >/dev/null 2>&1; then PKG="brew"; fi
    ;;
  Linux)
    if   command -v apt-get >/dev/null 2>&1; then PKG="apt"
    elif command -v dnf     >/dev/null 2>&1; then PKG="dnf"
    elif command -v pacman  >/dev/null 2>&1; then PKG="pacman"
    fi
    ;;
esac

# Package installs on Linux need root; run them through sudo when we are not it.
as_root() {
  if [ "$(id -u)" = 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    echo "  running: sudo $*"
    sudo "$@"
  else
    fail "need root to run: $*"
    return 1
  fi
}

# The client package name for a given major, or the unversioned one when the
# major is empty.
client_package() {
  local major="$1"
  case "$PKG" in
    brew)   if [ -n "$major" ]; then echo "postgresql@$major"; else echo "libpq"; fi ;;
    apt)    if [ -n "$major" ]; then echo "postgresql-client-$major"; else echo "postgresql-client"; fi ;;
    dnf)    if [ -n "$major" ]; then echo "postgresql$major"; else echo "postgresql"; fi ;;
    pacman) echo "postgresql-libs" ;;
  esac
}

install_package() {
  local pkg="$1"
  case "$PKG" in
    brew)   brew install "$pkg" ;;
    apt)    as_root apt-get update && as_root apt-get install -y "$pkg" ;;
    dnf)    as_root dnf install -y "$pkg" ;;
    pacman) as_root pacman -S --needed --noconfirm "$pkg" ;;
    *)      return 1 ;;
  esac
}

manual_hint() {
  echo "  Install the PostgreSQL client tools manually: https://www.postgresql.org/download/"
}

# ----------------------------------------------------------------- node.js ---

step "Node.js (>= $MIN_NODE_MAJOR)"

if ! command -v node >/dev/null 2>&1; then
  fail "node not found"
  echo "  Install Node.js $MIN_NODE_MAJOR or newer: https://nodejs.org"
  note_missing
else
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$NODE_MAJOR" -lt "$MIN_NODE_MAJOR" ]; then
    fail "node $(node -v) is older than v$MIN_NODE_MAJOR"
    echo "  Upgrade Node.js: https://nodejs.org"
    note_missing
  else
    ok "node $(node -v)"
  fi
fi

# -------------------------------------------------------------------- pnpm ---

step "pnpm"

if command -v pnpm >/dev/null 2>&1; then
  ok "pnpm $(pnpm --version)"
elif command -v corepack >/dev/null 2>&1; then
  warn "pnpm not found, but corepack is available"
  if confirm "Enable pnpm through corepack?"; then
    corepack enable pnpm
    ok "pnpm $(pnpm --version)"
  else
    note_missing
  fi
else
  fail "pnpm not found"
  echo "  Enable it with: corepack enable pnpm"
  note_missing
fi

# ------------------------------------------------- postgresql client tools ---

step "PostgreSQL client tools"

# pgcop looks beyond PATH, so this search has to as well, or --check would
# report a missing tool that pgcop finds perfectly well at runtime.
SEARCH_DIRS=(
  /opt/homebrew/opt/libpq/bin
  /usr/local/opt/libpq/bin
  /opt/homebrew/bin
  /usr/local/bin
  /usr/bin
)
for dir in /opt/homebrew/opt/postgresql@*/bin /usr/local/opt/postgresql@*/bin \
           /usr/lib/postgresql/*/bin /usr/pgsql-*/bin \
           "/Applications/Postgres.app/Contents/Versions"/*/bin; do
  [ -d "$dir" ] && SEARCH_DIRS+=("$dir")
done

# Majors that have BOTH pg_dump and pg_restore, which is what pgcop requires.
found_majors() {
  local seen=""
  local dump_path major
  while IFS= read -r dump_path; do
    [ -x "$dump_path" ] || continue
    [ -x "${dump_path%/pg_dump}/pg_restore" ] || continue
    major="$("$dump_path" --version 2>/dev/null | grep -oE '[0-9]+' | head -1)" || continue
    [ -n "$major" ] || continue
    case " $seen " in *" $major "*) continue ;; esac
    seen="$seen $major"
  done < <(
    { command -v pg_dump 2>/dev/null || true
      for d in "${SEARCH_DIRS[@]}"; do echo "$d/pg_dump"; done
    } | sort -u
  )
  echo "${seen# }"
}

# Ask the server what major it is, so the client can be matched to it.
detect_server_major() {
  local url="$1"
  command -v psql >/dev/null 2>&1 || return 1
  local num
  num="$(psql "$url" -tAc 'SHOW server_version_num' 2>/dev/null | tr -d '[:space:]')" || return 1
  [ -n "$num" ] || return 1
  echo $((num / 10000))
}

if [ -z "$WANTED_MAJOR" ] && [ -n "$SERVER_URL" ]; then
  if detected="$(detect_server_major "$SERVER_URL")"; then
    WANTED_MAJOR="$detected"
    ok "server reports PostgreSQL $WANTED_MAJOR; will match the client to it"
  else
    warn "could not read the server version from --server/\$DATABASE_URL"
  fi
fi

MAJORS="$(found_majors)"

if [ -n "$MAJORS" ]; then
  ok "pg_dump/pg_restore found for major(s):$(printf ' %s' $MAJORS)"
else
  fail "no matching pg_dump and pg_restore found"
fi

# What still needs installing: any client at all, or the specific major asked for.
NEEDED_PKG=""
if [ -z "$MAJORS" ]; then
  NEEDED_PKG="$(client_package "$WANTED_MAJOR")"
elif [ -n "$WANTED_MAJOR" ]; then
  case " $MAJORS " in
    *" $WANTED_MAJOR "*)
      ok "client $WANTED_MAJOR is already installed"
      ;;
    *)
      warn "no client for PostgreSQL $WANTED_MAJOR (a newer client emits settings an older server rejects)"
      NEEDED_PKG="$(client_package "$WANTED_MAJOR")"
      ;;
  esac
fi

if [ -n "$NEEDED_PKG" ]; then
  note_missing
  if [ -z "$PKG" ]; then
    fail "no supported package manager detected on $PLATFORM"
    manual_hint
  else
    echo "  Would install: $BOLD$NEEDED_PKG$RESET (via $PKG)"
    if confirm "Install $NEEDED_PKG now?"; then
      if install_package "$NEEDED_PKG"; then
        MAJORS="$(found_majors)"
        ok "clients now available:$(printf ' %s' $MAJORS)"
        MISSING=$((MISSING - 1))
      else
        fail "installing $NEEDED_PKG failed"
        manual_hint
      fi
    fi
  fi
fi

# Homebrew's postgres formulae are keg-only, so nothing lands on PATH. pgcop
# searches those directories itself; warn only so the user is not surprised
# when `pg_dump --version` in their shell disagrees with pgcop.
if [ "$PKG" = "brew" ] && [ -n "$MAJORS" ] && ! command -v pg_dump >/dev/null 2>&1; then
  warn "pg_dump is not on your PATH (Homebrew keeps these formulae keg-only)"
  echo "  pgcop finds it anyway. To use it in your shell too:"
  echo "    export PATH=\"\$(brew --prefix)/opt/libpq/bin:\$PATH\""
fi

# ------------------------------------------------------- project packages ---

step "Project dependencies"

if [ "$CHECK_ONLY" = 1 ]; then
  if [ -d node_modules ]; then
    ok "node_modules present (run without --check to refresh)"
  else
    warn "node_modules missing (run without --check to install)"
    note_missing
  fi
elif ! command -v pnpm >/dev/null 2>&1; then
  fail "cannot install dependencies without pnpm"
  note_missing
else
  pnpm install
  ok "dependencies installed"
fi

# ----------------------------------------------------------------- verify ---

step "Verify"

if [ "$CHECK_ONLY" = 1 ]; then
  warn "skipped (--check)"
elif [ -d node_modules ] && command -v pnpm >/dev/null 2>&1; then
  # The unit suite exercises the same discovery logic pgcop uses at runtime,
  # so a pass here means pgcop will find these tools too.
  if pnpm test; then
    ok "unit tests pass"
  else
    fail "unit tests failed"
    note_missing
  fi
else
  warn "skipped (dependencies not installed)"
fi

# ---------------------------------------------------------------- summary ---

step "Summary"

if [ "$MISSING" -gt 0 ]; then
  fail "$MISSING item(s) still need attention (see above)"
  exit 1
fi

ok "pgcop is ready. Run it with: pnpm start"

if [ -n "$MAJORS" ] && [ -n "$WANTED_MAJOR" ]; then
  case " $MAJORS " in
    *" $WANTED_MAJOR "*) ;;
    *) warn "still no client for PostgreSQL $WANTED_MAJOR; copies into that server may report skipped settings" ;;
  esac
fi
