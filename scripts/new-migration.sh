#!/usr/bin/env bash
# Legt eine zusätzliche Migration aus dem Unterschied zwischen Datenbank und Schema an
# und spielt sie ein. Aufruf: scripts/new-migration.sh <name>
# (prisma migrate dev verlangt eine interaktive Konsole; dieser Weg funktioniert überall.)
set -euo pipefail
name="${1:?Name der Migration fehlt}"
cd "$(dirname "$0")/.."
stamp="$(date -u +%Y%m%d%H%M%S)"
dir="prisma/migrations/${stamp}_${name}"
sql="$(npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script 2>/dev/null | sed '/^Loaded Prisma config/d')"
if [ -z "$(echo "$sql" | grep -v '^--' | tr -d '[:space:]')" ]; then
  echo "Keine Schemaänderung gefunden."
  exit 0
fi
mkdir -p "$dir"
printf '%s\n' "$sql" > "$dir/migration.sql"
echo "Migration angelegt: $dir"
npx prisma migrate deploy
npx prisma generate
