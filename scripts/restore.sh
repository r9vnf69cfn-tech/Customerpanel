#!/usr/bin/env bash
# Wiederherstellung einer Sicherung in eine leere Datenbank und einen leeren Ordner.
#
#   scripts/restore.sh <archiv.tar.gz> <ziel-datenbank-url> <ziel-ordner>
#
# Schreibt nie in eine Datenbank, die schon Tabellen enthält, und nie in einen Ordner, der
# schon Dateien enthält – eine laufende Anwendung lässt sich so nicht versehentlich überschreiben.
# Fehlt die Zieldatenbank, wird sie angelegt (das Konto braucht dafür CREATEDB).
# Danach prüft das Skript: Zeilenzahl jeder Tabelle gegen das Verzeichnis der Sicherung und die
# Prüfsumme jeder in der Datenbank verzeichneten Datei. Rückgabewert 0 nur, wenn alles stimmt.
# Ablauf und Umschalten der Anwendung: docs/betrieb.md.
set -euo pipefail

[ $# -eq 3 ] || { echo "Aufruf: scripts/restore.sh <archiv.tar.gz> <ziel-datenbank-url> <ziel-ordner>" >&2; exit 2; }
ARCHIVE="$1"; TARGET_URL="${2%%\?*}"; TARGET_DIR="$3"
[ -f "$ARCHIVE" ] || { echo "Archiv nicht gefunden: $ARCHIVE" >&2; exit 2; }
for tool in pg_restore psql tar sha256sum; do command -v "$tool" >/dev/null || { echo "Werkzeug fehlt: $tool" >&2; exit 2; }; done

DB_NAME="${TARGET_URL##*/}"
ADMIN_URL="${TARGET_URL%/*}/postgres"
[ -n "$DB_NAME" ] || { echo "Die Zieladresse nennt keine Datenbank." >&2; exit 2; }
case "$DB_NAME" in *[!A-Za-z0-9_]*) echo "Ungültiger Datenbankname: $DB_NAME" >&2; exit 2 ;; esac

if [ -d "$TARGET_DIR" ] && [ -n "$(ls -A "$TARGET_DIR")" ]; then
  echo "Der Zielordner $TARGET_DIR ist nicht leer. Bitte einen neuen Ordner angeben." >&2; exit 2
fi
if [ "$(psql "$ADMIN_URL" -Atc "select 1 from pg_database where datname='$DB_NAME'")" = "1" ]; then
  TABLES="$(psql "$TARGET_URL" -Atc "select count(*) from information_schema.tables where table_schema='public'")"
  if [ "$TABLES" != "0" ]; then
    echo "Die Datenbank $DB_NAME enthält bereits $TABLES Tabellen. Bitte eine leere Datenbank angeben." >&2; exit 2
  fi
else
  echo "Lege Datenbank $DB_NAME an …"
  psql "$ADMIN_URL" -q -c "create database \"$DB_NAME\""
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
tar -C "$WORK" -xzf "$ARCHIVE"
for part in datenbank.dump dateien.tar MANIFEST.txt; do [ -f "$WORK/$part" ] || { echo "Im Archiv fehlt $part." >&2; exit 1; }; done

echo "Prüfe Archiv …"
for part in datenbank.dump dateien.tar; do
  want="$(grep "^sha256 $part " "$WORK/MANIFEST.txt" | cut -d' ' -f3)"
  have="$(sha256sum "$WORK/$part" | cut -d' ' -f1)"
  [ "$want" = "$have" ] || { echo "Prüfsumme von $part stimmt nicht – das Archiv ist beschädigt." >&2; exit 1; }
done

echo "Stelle Datenbank wieder her …"
pg_restore --no-owner --no-privileges --exit-on-error --dbname "$TARGET_URL" "$WORK/datenbank.dump"

echo "Stelle Dateien wieder her nach $TARGET_DIR …"
mkdir -p "$TARGET_DIR"
tar -C "$TARGET_DIR" -xf "$WORK/dateien.tar"

echo "Prüfe Ergebnis …"
FAIL=0
TABLE_COUNT=0
while read -r _ table want; do
  have="$(psql "$TARGET_URL" -Atc "select count(*) from \"$table\"" 2>/dev/null || echo fehlt)"
  TABLE_COUNT=$((TABLE_COUNT + 1))
  if [ "$have" != "$want" ]; then echo "  ABWEICHUNG $table: gesichert $want, wiederhergestellt $have"; FAIL=1; fi
done < <(grep '^tabelle ' "$WORK/MANIFEST.txt")
echo "  $TABLE_COUNT Tabellen verglichen"
grep -E '^tabelle (Company|Order|Invoice|Payment|Task|FileAsset|AuditLog|User) ' "$WORK/MANIFEST.txt" | sed 's/^tabelle /    /'

FILES=0; MISSING=0; BROKEN=0
while IFS='|' read -r key sum; do
  [ -n "$key" ] || continue
  FILES=$((FILES + 1))
  if [ ! -f "$TARGET_DIR/$key" ]; then MISSING=$((MISSING + 1)); echo "  FEHLT $key"; continue; fi
  [ "$(sha256sum "$TARGET_DIR/$key" | cut -d' ' -f1)" = "$sum" ] || { BROKEN=$((BROKEN + 1)); echo "  PRÜFSUMME FALSCH $key"; }
done < <(psql "$TARGET_URL" -Atc 'select "storageKey", "sha256" from "FileAsset" where "deletedAt" is null order by 1')
echo "  $FILES verzeichnete Dateien geprüft: $MISSING fehlen, $BROKEN mit falscher Prüfsumme"
# Dateien, die schon vor der Sicherung im Speicher fehlten, sind kein Fehler der Wiederherstellung –
# sie werden trotzdem gemeldet, damit es auffällt.
[ "$BROKEN" = "0" ] || FAIL=1
[ "$MISSING" = "0" ] || FAIL=1

if [ "$FAIL" = "0" ]; then
  echo "Wiederherstellung geprüft: Zeilenzahlen und Dateien stimmen mit der Sicherung überein."
  echo "Anwendung dagegen starten mit:"
  echo "  DATABASE_URL=\"${TARGET_URL%%:*}://…/$DB_NAME\"  STORAGE_DIR=\"$TARGET_DIR\""
else
  echo "Wiederherstellung mit Abweichungen – bitte die Meldungen oben prüfen." >&2
  exit 1
fi
