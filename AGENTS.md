<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

## Shield Digital – Arbeitsregeln für dieses Projekt

Agentursoftware und Kundenportal. Oberfläche, Kommentare und Commit-Texte sind deutsch.
Stand und offene Punkte stehen in `BACKLOG.md`, Start und Betrieb in `README.md` und `docs/`.

### Aufbau

| Ort | Inhalt |
| --- | --- |
| `prisma/schema.prisma` | Datenmodell. Neue Migration: `npm run db:new-migration <name>` (nur additiv). |
| `prisma/seed*` | Demodaten: entstehen über dieselben Fachfunktionen wie im Betrieb (`npm run db:seed`). |
| `src/server/*.ts` | Fachfunktionen ohne Oberfläche: idempotent, transaktionssicher, mit Protokoll (`audit`, `logActivity`). |
| `src/lib/*.ts` | Rechte, Sitzung, Zugriffsfilter, Geld, Datum, Eingabeprüfung, Bezeichnungen. |
| `src/components/ui/*` | Gemeinsame Bausteine der Oberfläche. |
| `src/app/(intern)/**` | Agenturoberfläche (Rahmen `InternalShell`). |
| `src/app/portal/**` | Kundenportal. |
| `src/app/(oeffentlich)/**` | Seiten ohne Anmeldung. |
| `src/app/api/**` | Dateiauslieferung, Dokumente, Zeitgeber, Webhooks. |
| `tests/*.test.ts` | Abnahmetests der Fachfunktionen gegen eine eigene Datenbank (`npm test`). |
| `e2e/*.cjs` | Browserprüfungen mit Playwright (`node e2e/shot.cjs …`). |

Eine Route besteht aus `page.tsx` (lädt Daten, prüft Rechte), bei Bedarf `data.ts` (Abfragen,
mit `cache` je Anfrage), `actions.ts` (`"use server"`) und Browserkomponenten mit `"use client"`.
Vorbild für Liste, Akte mit Reitern, Aktionen und Dialoge: `src/app/(intern)/auftraege/`.

### Regeln, die immer gelten

1. **Rechte serverseitig, bei jedem Zugriff.** Jede Seite beginnt mit `requireStaff()`,
   `requirePermission(…)` oder `requirePortalViewer()`. Jede Abfrage auf Aufträge oder Kunden
   trägt `orderScope(user)`, `companyScope(user)` oder `portalOrderScope(viewer)`. Jede
   Serveraktion ruft `actionUser(…Rechte)` oder `portalActor()` und prüft den Zugriff auf den
   konkreten Datensatz (`assertOrderAccess`), bevor sie etwas ändert. IDs aus dem Browser sind
   nie ein Zugriffsnachweis. Das gilt auch für Suche, Export, Dateien, Berichte und PDFs.
   Interne Finanzzahlen (Preise, Kosten, Marge) nur mit `finance.view` bzw. `finance.margins`.
   Achtung Prisma: Ein leerer Filter innerhalb von `OR` zählt als „trifft nie zu“. Die Filter
   liefern für vollen Zugriff `{}` – in `OR` deshalb `{ order: { is: orderScope(user) } }` bzw.
   `{ company: { is: companyScope(user) } }` schreiben. Unter Seiten mit Zugriffsprüfung keine
   `loading.tsx` anlegen: Sie macht aus `forbidden()`/`notFound()` eine Antwort mit Status 200.
2. **Fachlogik gehört nach `src/server`.** Aktionen prüfen Eingabe und Rechte und rufen dann
   eine Fachfunktion. Regeln (Automationen) und Schaltflächen rufen dieselbe Funktion; sie ist
   idempotent (eindeutige Schlüssel in der Datenbank), damit Wiederholungen nichts doppelt anlegen.
3. **Serveraktionen** entstehen mit `formAction(zodSchema, handler)` oder `dataAction` aus
   `@/lib/action`; Eingaben prüfen die Bausteine aus `@/lib/validation` (`zMoney`, `zDay`,
   `zQuantity`, …). Fachliche Fehler: `throw new ActionError("verständlicher Satz", { feld: "…" })`.
   Gleichzeitiges Bearbeiten: `lockVersion` als verstecktes Feld `version` mitsenden und mit
   `assertVersion` bzw. `expectedVersion` prüfen.
4. **Festkomma.** Geld in Cent, Mengen in Tausendsteln, Prozent in Basispunkten, Dauer in Minuten;
   gerechnet wird mit `@/lib/money` und `@/lib/quote-calc`. Kalendertage sind `Date` um 00:00 UTC
   (`@/lib/dates`: `today()`, `parseDay`, `formatDay`, `relativeDay` …), nie lokale Zeit.
5. **Nichts vortäuschen.** Keine Schaltfläche ohne Wirkung, keine erfundenen Zahlen, keine
   Anbindung als „verbunden“ zeigen, die es nicht ist. Fehlende Werte bleiben leer („–“), nie 0.
   Veröffentlichen, Budget- und Preisänderungen sowie das Ausstellen von Rechnungen brauchen
   eine bewusste menschliche Aktion. Geheimnisse erscheinen nie in Antworten oder Protokollen.
6. **Nur fiktive Demodaten** (`*.example`-Adressen).

### Oberfläche

- Gestaltung über die Tokens und Klassen in `src/app/globals.css`: `.label`, `.statement`,
  `.num`, `.link`, `.btn` (`-primary/-secondary/-quiet/-danger/-ok/-sm/-lg/-icon`), `.input`
  (`-sm/-lg/-cell`), `.check`, `.panel`, `.state` (`-info/-ok/-warn/-bad/-open`), `.notice`,
  `.tbl`, `.kbd`, `dialog.dialog`, `.skeleton`. Farben nur aus den Tokens (`text-ink-mute`,
  `bg-well`, `border-line`, `text-cobalt` …) – die Tailwind-Standardpalette ist entfernt.
  Rot, Gelb und Grün stehen ausschließlich für fachliche Zustände.
- Bausteine: `PageHeader`, `Section`, `State`, `Money`, `Fact`, `EmptyState`, `Pagination`,
  `Meter`, `Explain` (`ui/page`), `ActionForm`, `Field`, `TextArea`, `SelectField`, `CheckField`,
  `SubmitButton`, `ActionButton` (`ui/form`), `Dialog`, `DialogActions`, `Menu`, `NavTabs`,
  `FilterBar` + `FilterSearch/FilterSelect/FilterCheck/FilterReset/ViewSwitch`, `SavedViews`,
  `Avatar`, `Person`, `AvatarStack`, `FileChip`, `FileThumb`, `FileInput`, `ActivityFeed`,
  `WaitingList`, `DocumentPreview` (Belegvorschau als Blatt aus `DocumentData`), `Icon`, `toast`. Bezeichnungen und Zustandsfarben stehen in `@/lib/labels`.
- Keine Kennzahl-Kacheln, Verläufe, Glasflächen, großen Schatten, Dauer-Badges oder
  Schmuckdiagramme. Feine Trennlinien, wenige Flächenebenen, tabellarische Ziffern (`.num`)
  für Beträge, Stunden und Termine. Jede Seite bekommt eine Komposition, die zu ihrer Aufgabe passt.
- Texte: kurzes, natürliches Deutsch in der Sie-Form. Schaltflächen benennen die Handlung
  („Briefing senden“, „Version 3 freigeben“, „Teilrechnung vorbereiten“). Keine Werbesprache.
- Jede Ansicht funktioniert bei 390 px Breite ohne waagerechtes Scrollen der Seite, mit langen
  Firmennamen, leeren Listen und langen Beträgen. Breite Tabellen stehen in einem eigenen
  Rollbereich oder werden auf dem Smartphone zu gestapelten Zeilen.
- Zustände gestalten: leer (`EmptyState` mit erstem Schritt), wird gespeichert (`SubmitButton`),
  Fehler am Feld und als Sammelmeldung (`ActionForm`), fehlendes Recht (`forbidden()`), Erfolg
  (`toast`). Tastatur: alles erreichbar, sichtbarer Fokus, Dialoge mit `data-autofocus`.
- Filter, Darstellung und Seitenzahl liegen in der Adresse (`@/lib/params`), Listen sind
  seitenweise geladen.

### Werkzeuge

```bash
npm run dev            # Entwicklungsserver
npm run db:seed        # Demodaten neu aufbauen (leert die Datenbank)
npx tsc --noEmit       # Typprüfung
npm test               # Abnahmetests (eigene Datenbank TEST_DATABASE_URL)
npm run lint
node e2e/shot.cjs <benutzer|-> <adresse> <ausgabe.png> [desktop|tablet|phone]
```

Beim Durchsuchen `src/generated` immer ausschließen (erzeugter Prisma-Client, sehr groß).
`prisma migrate dev` und `migrate reset` sind hier nicht verwendbar; siehe `scripts/new-migration.sh`.
