# Shield Digital

Agentursoftware und Kundenportal: Vertrieb, Angebote, Aufträge, Briefing, Freigaben, Nachträge,
Abrechnung, Betreuungsverträge, Zeiterfassung, Werbe- und Website-Projekte, Berichte.
Next.js 16 (App Router), TypeScript, PostgreSQL, Prisma 7, better-auth. Oberfläche und Code­kommentare sind deutsch.

Stand und offene Punkte: [`BACKLOG.md`](BACKLOG.md) · Betrieb: [`docs/betrieb.md`](docs/betrieb.md) ·
Anbindungen: [`docs/integrationen.md`](docs/integrationen.md) · Buchhaltungsexport: [`docs/buchhaltung.md`](docs/buchhaltung.md) ·
Regeln für die Weiterentwicklung: [`AGENTS.md`](AGENTS.md)

## Start in sechs Schritten

Voraussetzungen: Node.js ab 22.18, PostgreSQL ab 14 (geprüft mit 16), für Sicherungen die
PostgreSQL-Werkzeuge `pg_dump`, `pg_restore`, `psql`.

```bash
# 1. Abhängigkeiten
npm install

# 2. Datenbanken anlegen (eine für die Anwendung, eine für die Tests)
createuser shield --pwprompt          # Passwort z. B. shield
createdb shield_dev  --owner shield
createdb shield_test --owner shield

# 3. Konfiguration
cp .env.example .env                  # danach APP_SECRET setzen: openssl rand -base64 32

# 4. Datenmodell einspielen
npm run db:migrate

# 5. Demodaten aufbauen (leert die Datenbank aus DATABASE_URL!)
npm run db:seed

# 6. Entwicklungsserver
npm run dev                           # http://localhost:3000
```

`npm run db:seed` nennt am Ende alle Demozugänge. Im Produktivbetrieb (`APP_MODE=live`) verweigert
der Befehl den Dienst, weil er alle Daten löscht.

## Demozugänge

Passwort für alle: `ShieldDemo!2026` · „Heute“ ist in den Demodaten der 04.12.2026.

| Rolle | Anmeldung | Sieht und darf |
| --- | --- | --- |
| Inhaberin | `inhaberin@shield-digital.example` | alles, einschließlich Preisen, Rollen, Einstellungen |
| Projektleitung | `projektleitung@shield-digital.example` | Vertrieb, Kunden, Aufträge, Rechnungen vorbereiten, Kalkulation |
| Mitarbeit | `mitarbeit@shield-digital.example` | Aufträge, Aufgaben, Freigaben – keine Finanzzahlen |
| Buchhaltung | `buchhaltung@shield-digital.example` | Rechnungen, Zahlungen, Ausgaben, Exporte |
| Freelancer | `freelancer@shield-digital.example` | nur freigeschaltete Aufträge, keine Finanzzahlen |
| Kundin (Geschäftsführung) | `m.hofstetter@lindgruen-gartenbau.example` | Kundenportal: Freigaben, Budget, Rechnungen |
| Kunde (Marketing) | `t.reuter@lindgruen-gartenbau.example` | Kundenportal: Material und Inhalte |
| Kundin (Buchhaltung) | `buchhaltung@lindgruen-gartenbau.example` | Kundenportal: Rechnungen |
| Kundin Meta-Projekt | `selin@roesterei-morgenrot.example` | Kundenportal: Sammelfreigabe von vier Motiven |
| Weitere Kunden | `h.albers@praxis-albers.example`, `verwaltung@praxis-albers.example`, `c.wessel@hotel-seeblick.example` | Kundenportal |

Demoaufträge: AU-2026-0001 Zahnarztpraxis Dr. Albers & Kollegen (laufende Betreuung) ·
AU-2026-0002 Lindgrün Garten- und Landschaftsbau GmbH (Website 4.800 €, Google Ads 650 €/Monat,
2.000 € Werbebudget direkt an Google) · AU-2026-0003 Kaffeerösterei Morgenrot OHG (Meta-Projekt).
Alle Personen, Firmen und Adressen sind erfunden (`*.example`).

E-Mails verlassen im Testbetrieb das System nicht: Sie liegen unter **Einstellungen → Testpostfach**
(dort stehen auch Einladungs- und Rücksetzlinks).

## Befehle

| Befehl | Zweck |
| --- | --- |
| `npm run dev` | Entwicklungsserver |
| `npm run build` · `npm start` | Produktionsbuild erzeugen und starten |
| `npm run db:migrate` | ausstehende Migrationen einspielen (`prisma migrate deploy`) |
| `npm run db:seed` | Demodaten neu aufbauen – **leert die Datenbank** |
| `npm run db:new-migration <name>` | neue, additive Migration aus dem Schema erzeugen |
| `npm test` | Abnahmetests der Fachfunktionen gegen `TEST_DATABASE_URL` (wird dabei geleert) |
| `npx tsc --noEmit` · `npm run lint` | Typprüfung · ESLint |
| `npm run jobs` | einen Zeitgeber-Lauf von der Kommandozeile auslösen |
| `npm run e2e` | alle Browserprüfungen nacheinander (siehe unten) |
| `node scripts/check-links.cjs` | Verweisprüfung: je Rolle anmelden, interne Links abrufen, 404/500 melden |
| `scripts/backup.sh` · `scripts/restore.sh` | Sicherung und Wiederherstellung (siehe `docs/betrieb.md`) |

### Browserprüfungen

Die Prüfungen in `e2e/*.cjs` (Playwright) spielen Abläufe über die Oberfläche durch und brauchen eine
laufende Anwendung mit frischen Demodaten.

```bash
npm run dev                                   # in einem zweiten Fenster
npm run e2e                                   # alle; vor jeder Prüfung wird neu geseedet
node e2e/run.cjs rechte daten                 # nur einzelne
node e2e/run.cjs --liste                      # was würde laufen?
node e2e/shot.cjs inhaberin@shield-digital.example /heute heute.png phone   # ein Bildschirmfoto
```

`E2E_BASE` setzt die Adresse (Vorgabe `http://localhost:3000`), `E2E_SEED_CMD` den Befehl für den
Neuaufbau (Vorgabe `npm run db:seed`). Nie gegen eine Datenbank mit echten Daten ausführen.

## Aufbau

| Ort | Inhalt |
| --- | --- |
| `prisma/schema.prisma`, `prisma/migrations/` | Datenmodell und Migrationen |
| `prisma/seed*` | Demodaten – entstehen über dieselben Fachfunktionen wie im Betrieb |
| `src/server/*.ts` | Fachfunktionen ohne Oberfläche: idempotent, transaktionssicher, mit Protokoll |
| `src/lib/*.ts` | Rechte, Sitzung, Zugriffsfilter, Geld, Datum, Eingabeprüfung, Dateispeicher |
| `src/components/ui/*` | gemeinsame Bausteine der Oberfläche |
| `src/app/(intern)/**` | Agenturoberfläche |
| `src/app/portal/**` | Kundenportal |
| `src/app/(oeffentlich)/**` | Seiten ohne Anmeldung (Anmeldung, Einladung, Anfrageformular, Downloadfreigabe) |
| `src/app/api/**` | Dateiauslieferung, PDFs, Zeitgeber, eingehende E-Mails |
| `tests/*.test.ts` | Abnahmetests gegen eine eigene Datenbank |
| `e2e/*.cjs` | Browserprüfungen |
| `scripts/` | Sicherung, Wiederherstellung, Verweisprüfung, Migrationshelfer |
| `storage/` | privater Dateispeicher (nicht im Webroot, nicht eingecheckt) |

Grundsätze, die überall gelten: Rechte werden serverseitig bei jedem Zugriff geprüft (Seiten,
Aktionen, Suche, Exporte, Dateien, PDFs). Geld wird in Cent gerechnet. Ausgestellte Belege sind
unveränderlich. Veröffentlichen, Preis- und Budgetänderungen sowie das Ausstellen von Rechnungen
brauchen eine bewusste Handlung eines Menschen. Eine Anbindung heißt nur „verbunden“, wenn eine
echte Prüfung gegen den Anbieter gelungen ist.
