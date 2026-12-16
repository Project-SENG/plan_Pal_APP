#!/usr/bin/env bash
# Usage: RESTORE_ADMIN_URL=postgres://user@host:5432/postgres infra/scripts/restore-verify.sh <backup-dir>
# Restores into a NEW throwaway database, compares it with the backup, then drops it.
set -euo pipefail
: "${RESTORE_ADMIN_URL:?set RESTORE_ADMIN_URL (a disposable server, never production)}"
dir=$(cd "${1:?backup directory required}" && pwd)
SCHEMAS=${SCHEMAS:-public}
here=$(cd "$(dirname "$0")" && pwd)

( cd "$dir" && sha256sum -c SHA256SUMS )

db="restore_check_$(date +%s)_$$"
query=""; [[ $RESTORE_ADMIN_URL == *\?* ]] && query="?${RESTORE_ADMIN_URL#*\?}"
base=${RESTORE_ADMIN_URL%%\?*}
target="${base%/*}/$db$query"
tmp=$(mktemp -d)
created=0
cleanup() {
  [ "$created" = 1 ] && psql "$RESTORE_ADMIN_URL" -X -q -c "DROP DATABASE IF EXISTS $db" >/dev/null
  rm -rf "$tmp"
}
trap cleanup EXIT

psql "$RESTORE_ADMIN_URL" -X -q -v ON_ERROR_STOP=1 -c "CREATE DATABASE $db TEMPLATE template0"
created=1
pg_restore --exit-on-error --no-owner --no-privileges -d "$target" "$dir/db.dump"
psql "$target" -X -q -At -v ON_ERROR_STOP=1 -v schemas="$SCHEMAS" -f "$here/fingerprint.sql" > "$tmp/restored.txt"

if diff -u "$dir/fingerprint.txt" "$tmp/restored.txt"; then
  echo "PASS: $(wc -l < "$tmp/restored.txt") tables match"
else
  echo "FAIL: restored data differs from backup" >&2
  exit 1
fi
