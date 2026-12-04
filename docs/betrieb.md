# Betriebsanleitung

Kurz und für die Person, die Shield Digital betreibt. Start und Befehle: [`README.md`](../README.md).
Anbindungen an andere Systeme: [`integrationen.md`](integrationen.md).

## 1. Was läuft

- **Anwendung:** ein Node.js-Prozess (`npm run build`, dann `npm start`, Vorgabe Port 3000) hinter
  einem Reverse-Proxy mit TLS. `APP_URL` muss die öffentliche Adresse sein – sie steht in jedem
  Link einer E-Mail.
- **Datenbank:** PostgreSQL (`DATABASE_URL`).
- **Dateispeicher:** ein privates Verzeichnis (`STORAGE_DIR`), nie im Webroot. Dateien werden nur
  über `/api/dateien/…` nach Rechteprüfung ausgeliefert.
- **Zeitgeber:** ein regelmäßiger Aufruf von außen (Abschnitt 4).

Datenbank und Dateispeicher gehören zusammen: Die Datenbank verzeichnet jede Datei mit Pfad und
Prüfsumme. Beide werden gemeinsam gesichert und gemeinsam wiederhergestellt.

## 2. Konfiguration

Alle Werte stehen in `.env` (Vorlage: `.env.example`). Geheimnisse gehören nicht ins Repository.

| Variable | Bedeutung |
| --- | --- |
| `DATABASE_URL` | PostgreSQL der Anwendung |
| `APP_URL` | öffentliche Adresse, ohne Schrägstrich am Ende |
| `APP_SECRET` | Sitzungen und Verschlüsselung hinterlegter Zugangsdaten. Mindestens 32 Zeichen. **Sicher verwahren:** Ohne dieses Geheimnis sind in einer wiederhergestellten Datenbank die hinterlegten SMTP- und Werbekonto-Zugangsdaten nicht lesbar und müssen neu eingetragen werden. |
| `APP_MODE` | `test` oder `live` (Abschnitt 3) |
| `STORAGE_DIR` | Dateispeicher |
| `CRON_SECRET` | schützt `/api/cron/tick` |
| `INTERNAL_SCHEDULER` | `1` startet einen Zeitgeber im Serverprozess (nur für lokale Installationen) |
| `INBOUND_EMAIL_SECRET` | schützt `/api/inbound/email` |
| `ANTHROPIC_API_KEY` | optional, für den Assistenten |
| `TEST_DATABASE_URL` | nur für `npm test`; wird bei jedem Lauf geleert |

## 3. Testbetrieb und Produktivbetrieb

Die Betriebsart entscheidet, ob E-Mails das System verlassen.

- **Testbetrieb** (`APP_MODE=test`, Vorgabe): Jede E-Mail bleibt im Ausgang und ist unter
  **Einstellungen → Testpostfach** lesbar, einschließlich Einladungs- und Rücksetzlinks. Ein gelber
  Streifen am oberen Rand jeder Seite zeigt den Testbetrieb an.
- **Produktivbetrieb:** Es braucht beides – `APP_MODE=live` in der Umgebung **und** den bewusst
  eingeschalteten Versand unter **Einstellungen → Integrationen** (dort wird der SMTP-Zugang
  hinterlegt und geprüft). Fehlt eines von beiden, bleibt es beim Testpostfach.

`npm run db:seed` löscht alle Daten und ist bei `APP_MODE=live` gesperrt. Eine Produktivinstallation
beginnt mit einer leeren, migrierten Datenbank (`npm run db:migrate`). Das erste Inhaberkonto entsteht mit
`OWNER_PASSWORD='…' npm run owner -- "Vorname Nachname" name@firma.de`; das Skript legt nur an, solange
es noch kein Inhaberkonto gibt. Stammdaten, Leistungen und Vorlagen pflegt die Inhaberin danach in den
Einstellungen – Leistungskatalog und Vorlagen der Demodaten werden dabei nicht übernommen.

Vor dem ersten echten Versand prüfen: Absender und Signatur (Einstellungen → Stammdaten und
Dokumente), SPF/DKIM der Absenderdomain beim Mailanbieter, Testmail aus den Integrationen.

## 4. Zeitgeber

Alles, was von der Uhr abhängt – zeitgesteuerte Regeln, Monatslauf der Betreuung, fällige
Positionen, Hinweise auf Zahlungserinnerungen, E-Mail-Versand, Abruf verbundener Werbekonten –
erledigt ein Aufruf:

```bash
curl -fsS -X POST -H "x-cron-secret: $CRON_SECRET" "$APP_URL/api/cron/tick"
```

Empfohlen alle 5 bis 15 Minuten per Cron oder Systemd-Timer. Der Aufruf darf beliebig oft kommen:
Jeder Auftrag ist wiederholbar, eine Sperre in der Datenbank verhindert parallele Läufe. Antworten:
200 gelaufen, 202 ein anderer Lauf ist aktiv, 401 falsches Geheimnis, 503 `CRON_SECRET` fehlt.
Von der Kommandozeile: `npm run jobs`. Ohne äußeren Aufruf lokal: `INTERNAL_SCHEDULER=1`.

Der Zeitgeber stellt keine Rechnung aus, versendet keine Mahnung von sich aus und ändert keine
Preise oder Budgets. Letzter Lauf und Ergebnis je Auftrag: **Einstellungen → Integrationen**;
Regeln und ihr Protokoll: **Einstellungen → Regeln** (`/einstellungen/automationen`).

## 5. Sicherung und Wiederherstellung

### Sichern

```bash
scripts/backup.sh /var/backups/shield          # liest DATABASE_URL und STORAGE_DIR aus Umgebung oder .env
BACKUP_KEEP=14 scripts/backup.sh /var/backups/shield   # behält die jüngsten 14 Archive
```

Ergebnis ist `shield-sicherung-JJJJMMTT-HHMMSS.tar.gz` mit dem Datenbank-Dump (`pg_dump`,
Custom-Format), dem Inhalt des Dateispeichers und `MANIFEST.txt` (Zeitpunkt, letzte Migration,
Zeilenzahl jeder Tabelle, Prüfsummen). Empfehlung: nachts per Cron, dazu das Archiv verschlüsselt
an einen zweiten Ort kopieren. Das Archiv enthält alle Kundendaten. `APP_SECRET` ist **nicht**
enthalten und wird getrennt verwahrt.

Der Dump ist in sich konsistent. Dateien, die während der Sicherung hochgeladen werden, können im
Archiv liegen, ohne in der Datenbank zu stehen – das ist unschädlich. Für einen exakt gleichen
Stand die Anwendung für die Dauer der Sicherung anhalten.

### Wiederherstellen

```bash
scripts/restore.sh <archiv.tar.gz> "postgresql://nutzer:passwort@host:5432/shield_neu" /srv/shield/storage-neu
```

Das Skript schreibt nur in eine **leere** Datenbank (legt sie an, wenn sie fehlt) und in einen
**leeren** Ordner – eine laufende Installation kann so nicht überschrieben werden. Danach prüft es
selbst: Prüfsummen des Archivs, Zeilenzahl jeder Tabelle gegen das Verzeichnis der Sicherung,
Vorhandensein und Prüfsumme jeder in der Datenbank verzeichneten Datei. Rückgabewert 0 nur, wenn
alles stimmt.

Umschalten: Anwendung anhalten, in `.env` `DATABASE_URL` und `STORAGE_DIR` auf die
wiederhergestellten Ziele setzen, `npm run db:migrate` (spielt Migrationen ein, die jünger sind als
die Sicherung), Anwendung starten, anmelden, einen Beleg und eine Datei öffnen. Zum Vergleich zeigt
**Einstellungen → Daten und Aufbewahrung → Sicherung** den aktuellen Bestand je Tabelle.

### Lokal geprüfter Durchlauf

Am 04.12.2026 in der Entwicklungsumgebung (PostgreSQL 16, Demodaten) vollständig durchgespielt:

1. `scripts/backup.sh` gegen die Entwicklungsdatenbank einer Instanz und ihren Dateispeicher:
   Archiv mit 2,7 MB, Verzeichnis mit 107 Tabellen und 42 Dateien.
2. `scripts/restore.sh` in eine neue Datenbank `shield_restore_w5` (vom Skript angelegt) und einen
   leeren Ordner: 107 Tabellen verglichen, keine Abweichung (u. a. 5 Kunden, 3 Aufträge, 8 Belege,
   6 Zahlungen, 78 Aufgaben, 82 Protokolleinträge, 12 Konten); 42 verzeichnete Dateien geprüft,
   0 fehlen, 0 mit falscher Prüfsumme.
3. Gegenprobe: Ein zweiter Aufruf mit derselben Datenbank und ein Aufruf mit dem schon gefüllten
   Ordner wurden beide abgelehnt (Rückgabewert 2), ohne etwas zu ändern.
4. Anwendung gegen die wiederhergestellte Datenbank und den wiederhergestellten Ordner gestartet,
   als Inhaberin angemeldet: Auftragsliste öffnet sich, die Seite „Sicherung“ zeigt dieselben
   Zahlen wie das Verzeichnis, das PDF der Rechnung RE-2026-0001 wird über `/api/dateien/…`
   ausgeliefert und hat die in der Datenbank verzeichnete Prüfsumme.

Nicht geprüft: Wiederherstellung auf einem anderen Rechner oder einer anderen
PostgreSQL-Hauptversion, sehr große Dateispeicher, verschlüsselte Ablage der Archive, und ob nach
der Wiederherstellung hinterlegte Zugangsdaten (SMTP, Werbekonten) mit demselben `APP_SECRET`
lesbar sind – in den Demodaten sind keine hinterlegt.

Die Wiederherstellung sollte auf der eigenen Installation mindestens einmal im Quartal geübt werden.

## 6. Aktualisierung

```bash
scripts/backup.sh /var/backups/shield   # 1. sichern
git pull                                # 2. neuen Stand holen
npm ci                                  # 3. Abhängigkeiten
npm run db:migrate                      # 4. Migrationen (nur additiv, kein Datenverlust)
npm run build                           # 5. Build
# 6. Prozess neu starten, anmelden, „Heute“ und einen Auftrag öffnen
```

Migrationen sind additiv; ein Zurückrollen des Codes auf den vorherigen Stand ist deshalb ohne
Rückbau der Datenbank möglich. Schlägt eine Migration fehl, bleibt die Anwendung auf dem alten Build
stehen – Sicherung wiederherstellen oder Ursache beheben und `npm run db:migrate` wiederholen.
`prisma migrate dev` und `migrate reset` werden in diesem Projekt nicht verwendet
(neue Migration: `npm run db:new-migration <name>`).

## 7. Rechte

- Rollen: Inhaber, Projektleitung, Mitarbeit, Buchhaltung, Freelancer, Kundenkontakt. Die Matrix
  steht an einer Stelle (`src/lib/permissions.ts`); einzelne Rechte lassen sich je Person ergänzen
  oder entziehen (**Einstellungen → Benutzer und Rollen**).
- Geprüft wird serverseitig bei jedem Zugriff – Seiten, Aktionen, Suche, Exporte, Dateien, PDFs.
  Ein Freelancer sieht nur ausdrücklich freigeschaltete Aufträge, ein Kundenkontakt nur die für
  ihn freigegebenen Bereiche seines Unternehmens.
- Interne Konten können die Anmeldung in zwei Schritten einschalten (Einstellungen → Mein Konto);
  Einladungen laufen ab. Die letzte Person mit der Rolle Inhaber lässt sich nicht sperren.
- Exportdateien kann nur die Person abrufen, die sie erstellt hat.

## 8. Daten: Export, Archiv, Aufbewahrung, Offboarding

Unter **Einstellungen → Daten und Aufbewahrung** (`/einstellungen/daten`, Rechte „Daten exportieren“
bzw. „Agentureinstellungen ändern“):

- **Kundenexport:** ZIP mit CSV, JSON und Originaldateien für genau einen Kunden; wahlweise zur
  Übergabe an den Kunden (ohne Internes) oder mit internen Notizen. Nie enthalten: Kostensätze,
  Kalkulation, Passwörter, Zugangsschlüssel.
- **Archiv:** Abgeschlossene Aufträge und Kunden ohne laufenden Auftrag ausblenden und zurückholen.
  Archivieren löscht nichts.
- **Aufbewahrung:** Fristen für Projektdateien, Anfragen ohne Auftrag, E-Mail-Kopien,
  Exportdateien und archivierte Kunden. Die Seite zeigt, was fällig ist; gelöscht oder
  anonymisiert wird ausschließlich durch einen bestätigten Lauf – auch der Zeitgeber löscht nichts.
  Ausgestellte Belege werden von keinem Lauf gelöscht.
- **Offboarding:** Prüfliste für Kunden (Aufträge und Verträge beenden, Rechnungen klären,
  Portalzugänge sperren, Export übergeben, archivieren) und für Mitarbeitende (Zuständigkeiten
  übergeben, Zugang sperren).

## 9. Protokolle

| Was | Wo |
| --- | --- |
| Wer hat wann was geändert (Preise, Belege, Rollen, Einstellungen, Exporte, Aufbewahrungsläufe) | Einstellungen → Änderungsprotokoll |
| Verlauf eines Auftrags oder Kunden | in der jeweiligen Akte |
| Läufe der Regeln, Zeitgeber, Abruf der Werbekonten | Einstellungen → Regeln, Einstellungen → Integrationen |
| Ausgehende E-Mails und Zustellfehler | Einstellungen → Testpostfach bzw. Integrationen |
| Technische Fehler | Standardausgabe des Node-Prozesses (journald, Docker-Logs) |

Protokolle und Fehlermeldungen enthalten keine Passwörter oder Zugangsschlüssel. Das
Änderungsprotokoll lässt sich in der Anwendung weder bearbeiten noch löschen.

## 10. Wenn etwas nicht geht

| Beobachtung | Ursache und Abhilfe |
| --- | --- |
| „Agentureinstellungen fehlen“ beim Start | Datenbank ist leer: `npm run db:migrate`, lokal danach `npm run db:seed` |
| E-Mails kommen nicht an | Testbetrieb aktiv (gelber Streifen)? SMTP unter Integrationen geprüft? Zeitgeber läuft? |
| Erinnerungen und Monatsläufe bleiben aus | Zeitgeber ruft nicht auf: Cron prüfen, Antwort von `/api/cron/tick` ansehen |
| Datei „im Speicher nicht mehr vorhanden“ (410) | `STORAGE_DIR` zeigt auf den falschen Ordner oder die Datei fehlt in der Wiederherstellung |
| Nach Wiederherstellung sind Integrationen „nicht eingerichtet“ | `APP_SECRET` weicht vom gesicherten Stand ab: richtiges Geheimnis setzen oder Zugangsdaten neu eintragen |
