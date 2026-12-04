# Buchhaltung: Export, E-Rechnung, Zahlungsimport

Stand der Umsetzung, geprüfte Fälle und was für den konkreten Betrieb einzurichten ist.
Fachfunktionen: `src/server/accounting-export.ts`, `src/server/payment-import.ts`,
`src/server/documents/xrechnung.ts`. Tests: `tests/finanzen2.test.ts`, `tests/rechnungen.test.ts`,
Browserprüfung `e2e/finanzen2.cjs`.

## 1. Buchhaltungsexport (`/finanzen/export`)

Rechte: „Daten exportieren“ (`data.export`) und „Finanzen ansehen“ (`finance.view`). Enthalten ist
nur, was die exportierende Person selbst sehen darf. Die ZIP-Datei liegt im privaten Dateispeicher
(Kategorie `EXPORT`) und wird nur an die Person ausgeliefert, die sie erstellt hat. Jeder Export
steht mit Zeitraum, Summen, Dateigröße und Prüfsumme (SHA-256) im Protokoll (`export.accounting`).

Ein Export umfasst höchstens 366 Tage und 1.500 Belege. Abgrenzung:

| Bestand | zählt nach | enthalten |
| --- | --- | --- |
| Ausgestellte Belege | Belegdatum | Rechnungen, Teil- und Schlussrechnungen, Stornobelege, Korrekturen – nie Entwürfe |
| Zahlungseingänge | Eingangsdatum | alle gebuchten Eingänge samt Zuordnungen |
| Ausgaben | Belegdatum | Eingangsrechnungen und Fremdkosten mit Beleg |

### Dateien im Archiv

Trennzeichen Semikolon, UTF-8 mit BOM, Zeilenende CRLF, Beträge in Euro mit Dezimalkomma ohne
Tausenderpunkt (`-1234,50`), Datum `TT.MM.JJJJ`. Texte, die mit `=`, `+`, `-` oder `@` beginnen,
werden entschärft, damit Tabellenprogramme sie nicht als Formel ausführen.

| Datei | Inhalt (Spalten) |
| --- | --- |
| `rechnungen.csv` | Belegnummer, Belegart, Belegdatum, Fällig am, Leistung von/bis, Kundennummer, Kunde, Rechnungsempfänger, USt-IdNr., Auftrag, Netto, Steuer, Brutto, Bezahlt, Gutgeschrieben, Offen, Zustand, Bezug auf Beleg, PDF, E-Rechnung |
| `rechnungspositionen.csv` | Belegnummer, Position, Bezeichnung, Menge, Einheit, Einzelpreis, Rabatt %, Steuersatz %, Netto, Kostenart, Leistung von/bis |
| `steuer.csv` | Belegnummer, Belegdatum, Steuersatz %, Netto, Steuer |
| `zahlungen.csv` | Zahlung, Eingang am, Betrag, Zahlungsart, Zahler, Verwendungszweck, Kundennummer, Kunde, Zugeordnet, Nicht zugeordnet, Herkunft |
| `zuordnungen.csv` | Zahlung, Eingang am, Belegnummer, Betrag – eine Zahlung kann mehrere Belege begleichen |
| `ausgaben.csv` | Belegdatum, Lieferant, Belegnummer des Lieferanten, Kategorie, Beschreibung, Auftrag, Kundennummer, Kunde, Netto, Steuer, Brutto, Bezahlt am, Weiterberechenbar, Beleg |
| `pruefung.csv` | Ergebnis der Belegprüfung je Beleg |
| `uebersicht.txt` | Zeitraum, Summen, fehlende Dateien, Formatangaben |
| `belege/` | ausgestelltes PDF und XRechnung je Beleg, benannt nach der Belegnummer |
| `eingangsbelege/` | Belege der Ausgaben |

Die Zahlen stammen unverändert aus den bei der Ausstellung eingefrorenen Belegen. Werbebudget, das
Kunden direkt an eine Plattform zahlen, ist kein Agenturumsatz und kommt im Export nicht vor;
ausgelegtes Werbebudget steht als Ausgabe der Kategorie „Werbekosten“ (durchlaufender Posten).

### Belegprüfung

Vor dem Export und auf der Seite wird jeder Beleg geprüft: PDF im Speicher vorhanden · Positionen
ergeben den Nettobetrag · Netto + Steuer = Brutto · Summen stimmen mit dem eingefrorenen Stand ·
Steueraufschlüsselung ergibt den Steuerbetrag · E-Rechnung wohlgeformt, mit Formatkennung,
Belegnummer, Belegdatum, Netto-, Brutto- und Zahlbetrag wie im Beleg. Fehler verhindern den Export
nicht, stehen aber sichtbar auf der Seite, in `pruefung.csv` und im Protokoll.

## 2. E-Rechnung

Implementiert ist **XRechnung 3.0 als UBL 2.1 Invoice** (EN 16931, Kennung
`urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0`). Die Datei entsteht beim
Ausstellen aus den eingefrorenen Zahlenwerten und ist an der Rechnung unter
`/api/dokumente/rechnung/{id}/xml` abrufbar. Das Format lässt sich in den Einstellungen ein- und
ausschalten; ohne eingeschaltetes Format entsteht nur das PDF.

Vor der Ausgabe prüft `validateEInvoice` Pflichtangaben und Rechenregeln (Auswahl aus BR-*,
BR-CO-* und BR-DE-*). Besteht ein Beleg die Prüfung nicht, entsteht keine XML-Datei; die Gründe
stehen an der Rechnung und in der Belegprüfung des Exports.

**Nicht implementiert:** ZUGFeRD/Factur-X (PDF/A-3 mit eingebetteter XML), CII-Syntax, Versand
über Peppol, Empfang und Lesen eingehender E-Rechnungen, DATEV-Buchungsstapel (EXTF). Die interne
Prüfung ersetzt nicht den offiziellen KoSIT-Validator.

### Geprüfte Fälle (automatische Tests)

- Summen des Exports stimmen mit den Belegen überein (Netto, Steuer, Brutto; Zahlungen und
  Zuordnungen).
- Eine E-Rechnung, deren Beträge nicht zum Beleg passen, wird als fehlerhaft gemeldet.
- CSV: Sonderzeichen, Anführungszeichen, Zeilenumbrüche, Schutz vor Formeln.
- Export wird privat abgelegt und protokolliert; ein leerer Zeitraum wird abgewiesen.
- Rechnung, Teilrechnung, Storno, Korrektur: Rundung und Steueraufschlüsselung (`tests/rechnungen.test.ts`).
- Im Browser: Export als ZIP abrufbar für die erstellende Person, 403 ohne `data.export`,
  Datei für andere Personen nicht abrufbar.

## 3. Zahlungsimport (`/finanzen/zahlungen/import`)

Rechte: „Rechnungen ausstellen“ (`finance.finalize`), „Finanzen ansehen“ und Sicht auf alle Kunden.
Ablauf: CSV-Datei einlesen → Spalten zuordnen (Datum, Betrag, Zahler, Verwendungszweck,
Trennzeichen, Kopfzeile, Dezimalzeichen – erkannt und änderbar) → Vorschau mit Ergebnis je Zeile →
bewusst buchen. Vor der Bestätigung entsteht keine Zahlung.

- Datei: `.csv`/`.txt`, UTF-8 oder Windows-1252, höchstens 700 KB und 500 Zeilen.
- Nur Eingänge werden angeboten; Ausgänge und unlesbare Zeilen stehen im Fehlerbericht.
- Zuordnungsvorschlag: Rechnungsnummer im Verwendungszweck, sonst der genaue offene Betrag einer
  Rechnung des erkannten Zahlers. Die Zuordnung wird beim Buchen serverseitig neu berechnet und
  gegen den offenen Betrag geprüft; passt sie nicht mehr, bleibt der Eingang „nicht zugeordnet“.
- Schutz vor Doppelimport: Jede Zeile erhält einen Schlüssel aus Datum, Betrag, Zahler und
  Verwendungszweck (`Payment.importKey`, eindeutig). Dieselbe Datei, ein überlappender Auszug
  oder ein gleichzeitiger zweiter Lauf legt nichts doppelt an. Ein von Hand erfasster Eingang
  mit gleichem Tag und Betrag wird als „mögliches Doppel“ gezeigt und ist nicht vorausgewählt.
- Der Dateiinhalt wird nach dem Buchen oder Verwerfen gelöscht; es bleibt das Ergebnis je Zeile.

**Nicht implementiert:** CAMT.053, MT940, direkte Bankanbindung (FinTS/PSD2).

## 4. Einrichtungsbedarf für den Betrieb

1. **Stammdaten der Agentur** (Einstellungen): Firmierung, Anschrift, Steuernummer oder USt-IdNr.,
   IBAN/BIC, E-Mail und Telefon – ohne sie besteht die E-Rechnung die Prüfung nicht.
2. **Kundendaten**: vollständige Rechnungsadresse; für öffentliche Auftraggeber die
   Leitweg-ID als Käuferreferenz am Beleg.
3. **Abstimmung mit der Steuerberatung**: Die CSV-Dateien sind ein neutrales Format. Kontenrahmen
   (SKR03/SKR04), Erlös- und Aufwandskonten, Steuerschlüssel und Debitorennummern werden nicht
   vergeben – die Zuordnung geschieht beim Einlesen in das Buchhaltungsprogramm.
4. **E-Rechnung extern prüfen**: vor dem ersten Versand an einen Empfänger, der XRechnung verlangt,
   eine Beispieldatei mit dem KoSIT-Validator prüfen.
5. **Bankexport**: einmal je Bank die Spaltenzuordnung prüfen; die Erkennung arbeitet mit den
   üblichen Spaltennamen (Buchungstag/Valuta, Betrag, Auftraggeber/Name, Verwendungszweck).
6. **Aufbewahrung**: Der Dateispeicher (ausgestellte PDFs, XML, Eingangsbelege, Exporte) gehört
   in die Datensicherung. Die Anwendung ersetzt kein revisionssicheres Archiv nach GoBD.
7. **Rechte**: `data.export` nur an Personen vergeben, die alle Finanzdaten sehen dürfen.

## 5. Weitere Seiten des Bereichs

- `/finanzen/ausgaben` – Eingangs- und Fremdkosten je Auftrag (`finance.view`, erfassen `finance.prepare`).
- `/finanzen/liquiditaet` – Vorschau mit einstellbaren Annahmen in der Adresse; tatsächliche
  Zahlungen, fällige Forderungen und geplante Abrechnung stehen getrennt. Gehälter, Miete, Steuern
  und der Kontostand sind dem System unbekannt und werden nicht erfunden.
- `/auftraege/{id}/finanzen` – Projektertrag; Kalkulation nur mit `finance.margins`.
- `/portal/rechnungen` – bereitgestellte Belege für Kontakte, die Rechnungen empfangen.
