#!/usr/bin/env bash
# Sicherung: Datenbank und privater Dateispeicher in ein datiertes Archiv.
#
#   scripts/backup.sh [zielordner]
#
# Liest DATABASE_URL und STORAGE_DIR aus der Umgebung, sonst aus .env im Projektordner.
# Ergebnis: <zielordner>/shield-sicherung-JJJJMMTT-HHMMSS.tar.gz mit
#   datenbank.dump   pg_dump im Custom-Format (ohne Eigentümer und Rechte)
#   dateien.tar      Inhalt des Dateispeichers
#   MANIFEST.txt     Zeitpunkt, Zeilenzahl je Tabelle, Anzahl Dateien, Prüfsummen
# Optional: BACKUP_KEEP=14 behält nur die jüngsten 14 Archive im Zielordner.
# Das Archiv enthält alle Kundendaten und gehört verschlüsselt an einen zweiten Ort.
# Wiederherstellen: scripts/restore.sh – Ablauf in docs/betrieb.md.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Liest einen Wert aus .env, wenn er nicht schon in der Umgebung steht.
env_value() {
  local name="$1" line
  [ -f "$ROOT/.env" ] || return 0
  line="$(grep -E "^${name}=" "$ROOT/.env" | tail -1 || true)"
  line="${line#*=}"; line="${line%\"}"; line="${line#\"}"
  printf '%s' "$line"
}

DATABASE_URL="${DATABASE_URL:-$(env_value DATABASE_URL)}"
STORAGE_DIR="${STORAGE_DIR:-$(env_value STORAGE_DIR)}"
STORAGE_DIR="${STORAGE_DIR:-./storage}"
case "$STORAGE_DIR" in /*) ;; *) STORAGE_DIR="$ROOT/${STORAGE_DIR#./}" ;; esac
TARGET="${1:-$ROOT/backups}"

[ -n "$DATABASE_URL" ] || { echo "DATABASE_URL fehlt (Umgebung oder .env)." >&2; exit 2; }
[ -d "$STORAGE_DIR" ] || { echo "Dateispeicher nicht gefunden: $STORAGE_DIR" >&2; exit 2; }
for tool in pg_dump psql tar sha256sum; do command -v "$tool" >/dev/null || { echo "Werkzeug fehlt: $tool" >&2; exit 2; }; done

# Prisma hängt Parameter wie ?schema=public an – die versteht libpq nicht.
PG_URL="${DATABASE_URL%%\?*}"
STAMP="$(date +%Y%m%d-%H%M%S)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$TARGET"

echo "Sichere Datenbank …"
pg_dump --format=custom --no-owner --no-privileges --file "$WORK/datenbank.dump" "$PG_URL"

echo "Sichere Dateispeicher $STORAGE_DIR …"
tar -C "$STORAGE_DIR" -cf "$WORK/dateien.tar" .

{
  echo "Shield Digital – Sicherung"
  echo "erstellt $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "datenbank $(psql "$PG_URL" -Atc 'select current_database()')"
  echo "migration $(psql "$PG_URL" -Atc 'select migration_name from _prisma_migrations where finished_at is not null order by finished_at desc limit 1' 2>/dev/null || echo unbekannt)"
  echo "dateien $(find "$STORAGE_DIR" -type f | wc -l | tr -d ' ')"
  echo "sha256 datenbank.dump $(sha256sum "$WORK/datenbank.dump" | cut -d' ' -f1)"
  echo "sha256 dateien.tar $(sha256sum "$WORK/dateien.tar" | cut -d' ' -f1)"
  psql "$PG_URL" -Atc "select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by 1" | while read -r table; do
    echo "tabelle $table $(psql "$PG_URL" -Atc "select count(*) from \"$table\"")"
  done
} > "$WORK/MANIFEST.txt"

ARCHIVE="$TARGET/shield-sicherung-$STAMP.tar.gz"
tar -C "$WORK" -czf "$ARCHIVE.teil" datenbank.dump dateien.tar MANIFEST.txt
mv "$ARCHIVE.teil" "$ARCHIVE"
chmod 600 "$ARCHIVE"

if [ -n "${BACKUP_KEEP:-}" ] && [ "$BACKUP_KEEP" -gt 0 ] 2>/dev/null; then
  ls -1t "$TARGET"/shield-sicherung-*.tar.gz 2>/dev/null | tail -n +"$((BACKUP_KEEP + 1))" | while read -r old; do
    echo "Entferne altes Archiv $(basename "$old")"
    rm -f -- "$old"
  done
fi

echo "Fertig: $ARCHIVE ($(du -h "$ARCHIVE" | cut -f1))"
grep -E '^(dateien|tabelle (Company|Order|Invoice|FileAsset|AuditLog)) ' "$WORK/MANIFEST.txt" | sed 's/^/  /'
