#!/usr/bin/env bash
# Usage: DATABASE_URL=... infra/scripts/backup.sh <output-dir>
# Writes db.dump, fingerprint.txt and SHA256SUMS from ONE database snapshot.
set -euo pipefail
: "${DATABASE_URL:?set DATABASE_URL}"
out=${1:?output directory required}
SCHEMAS=${SCHEMAS:-public}
here=$(cd "$(dirname "$0")" && pwd)
umask 077
mkdir -p "$out"
[ -z "$(ls -A "$out")" ] || { echo "output directory must be empty" >&2; exit 1; }
export OUT="$out" SCHEMAS DATABASE_URL

psql "$DATABASE_URL" -X -q -At -v ON_ERROR_STOP=1 -v schemas="$SCHEMAS" <<SQL
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT pg_export_snapshot() AS snap \gset
\setenv SNAP :snap
\! pg_dump "\$DATABASE_URL" -Fc --snapshot="\$SNAP" -f "\$OUT/db.dump" && touch "\$OUT/.dumped"
\o '$out/fingerprint.txt'
\i '$here/fingerprint.sql'
\o
COMMIT;
SQL

[ -f "$out/.dumped" ] || { echo "pg_dump failed" >&2; exit 1; }
rm "$out/.dumped"
[ -s "$out/fingerprint.txt" ] || { echo "no tables found in schemas: $SCHEMAS" >&2; exit 1; }
( cd "$out" && sha256sum db.dump fingerprint.txt > SHA256SUMS )
echo "backup ok: $out ($(wc -l < "$out/fingerprint.txt") tables)"
