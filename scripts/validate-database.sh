#!/usr/bin/env bash
# Validate every VisTa migration on an isolated, throwaway PostgreSQL cluster (no paid resources).
# Starts a private cluster in a temporary directory (Unix socket only, no TCP), runs
# src/lib/database.test.ts against it and removes it afterwards. Needs the PostgreSQL server binaries
# (for example the postgresql-16 package); set PG_BIN to their directory if they are elsewhere.
# To use an existing disposable server instead, set VISTA_TEST_DATABASE_URL to a superuser URL.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -n "${VISTA_TEST_DATABASE_URL:-}" ]; then exec node --import tsx --test src/lib/database.test.ts; fi
BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
[ -x "$BIN/initdb" ] || { echo "PostgreSQL server binaries not found; install postgresql or set PG_BIN." >&2; exit 1; }
DIR="$(mktemp -d)"
as_pg() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }
[ "$(id -u)" = 0 ] && chown postgres "$DIR"
cleanup() { as_pg "$BIN/pg_ctl" -D "$DIR/data" -m fast stop >/dev/null 2>&1 || true; rm -rf "$DIR"; }
trap cleanup EXIT
as_pg "$BIN/initdb" -D "$DIR/data" -A trust -U postgres --no-instructions >/dev/null
as_pg "$BIN/pg_ctl" -D "$DIR/data" -o "-k $DIR -c listen_addresses='' -c max_connections=60" -l "$DIR/log" -w start >/dev/null
"$BIN/postgres" --version
export VISTA_TEST_DATABASE_URL="postgresql://postgres@localhost/postgres?host=$DIR"
node --import tsx --test src/lib/database.test.ts
