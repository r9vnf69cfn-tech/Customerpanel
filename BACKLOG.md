# Backlog

Kurzer Stand je Etappe: **umgesetzt**, **geprüft** (automatischer Test oder Durchlauf im Browser), **offen**.

## Grundlage

| Thema | Umgesetzt | Geprüft |
| --- | --- | --- |
| Next.js 16, TypeScript, PostgreSQL, Prisma 7, better-auth, privater Dateispeicher, PDF serverseitig | ja | Build, Migration |
| Datenmodell (Kunden, Vertrieb, Katalog, Angebote, Aufträge, Vorlagen, Briefing, Freigaben, Nachträge, Abrechnung, Verträge, Zeit, Werbung, Website, Support, Berichte, Regeln) | ja | Migration |
| Design-Tokens, Signet, Wortmarke, Bausteine der Oberfläche | ja | Sichtprüfung |
| Anmeldung, Rollen, Rechtematrix, Zugriffsfilter | ja | Abnahmetests |
| Demodaten als erzählte Geschichte über die Fachfunktionen | ja | Seed-Lauf |

## Fachfunktionen (ohne Oberfläche)

| Thema | Umgesetzt | Geprüft |
| --- | --- | --- |
| Preisfindung mit Preisversionen, Kundenpreisen, Staffeln | ja | Abnahme 1 |
| Angebot → Auftrag mit Leistungen, Ergebnissen, Aufgaben, Briefing, Zahlungsplan | ja | Abnahme 1 |
| Nachträge: erst nach Bestätigung Umfang und Abrechnung, genau einmal | ja | Abnahme 6 |
| Abrechnung: Anzahlung, Schlussrechnung, Storno, Korrektur, Nummernkreis, PDF, XRechnung | ja | Abnahme 7, 8 |
| Zahlungen: Teilzahlung, Sammelüberweisung, Zahlungszusage, Erinnerungen | ja | Abnahme 9 |
| Betreuungsverträge: Monatslauf ohne Doppel, Kontingent, Preisänderung | ja | Abnahme 10 |
| Freigaben mit Versionen und Einzelentscheidungen, Blockierungen aus dem Zustand | ja | Seed-Lauf |
| Regelwerk mit acht vorbereiteten Regeln, Protokoll, Wiederholung ohne Doppel | ja | Seed-Lauf |

## Oberfläche

| Bereich | Umgesetzt | Geprüft |
| --- | --- | --- |
| Rahmen, Navigation nach Rolle, Testbetrieb-Hinweis | ja | Sichtprüfung |
| Kopfleiste: Befehlssuche (Strg/⌘ + K, „/“), Schnellerfassung (Telefonnotiz, Aufgabe, Zeit, Kundenwunsch, Ausgabe, Zahlungseingang) | ja | `e2e/kopfleiste.cjs`, Desktop/Smartphone |
| Globale Suche mit Zugriffsfiltern je Gruppe | ja | `tests/suche.test.ts`, `e2e/kopfleiste.cjs` |
| Eingang: ungelesen/alle, nach Art, gebündelte Ereignisse | ja | Sichtprüfung Desktop/Smartphone |
| Heute: nächste Entscheidung, Tagesplan, „Wer wartet auf wen?“, gefährdete Meilensteine, 30-Tage-Vorschau, Auslastung | ja | Sichtprüfung Desktop/Smartphone |
| Auftragsliste mit Filtern und gespeicherten Ansichten | ja | Sichtprüfung Desktop/Smartphone |
| Auftragsakte: Kopf, aktueller Arbeitsschritt, Übersicht | ja | Sichtprüfung Desktop/Smartphone |
| Kalender: Monat und Liste, meine Termine/Team, Besprechung planen, ändern, absagen | ja | `tests/kapazitaet.test.ts`, `e2e/kalender.cjs`, Desktop/Smartphone |
| Auslastung je Person und Woche, Abwesenheiten mit Vertretung, reservierte Zeit | ja | `tests/kapazitaet.test.ts`, `e2e/kalender.cjs` |
| Vertretungsansicht: letzter Stand, nächste Zusage, Ansprechpartner, offene Risiken, Aufgabe übernehmen | ja | `e2e/kalender.cjs`, Desktop/Smartphone |
| Besprechungsmodus: Gesprächspunkte, Ergebnisse festhalten, Abschluss mit Protokoll, Aufgaben, Zusagen; Kundenupdate als Entwurf, Veröffentlichung nur bewusst | ja | `tests/besprechung.test.ts`, `e2e/besprechung.cjs`, Desktop/Smartphone |
| Angebote: Liste, Anlegen, Editor mit Paketen, Varianten, Optionen, Rabatten, Zahlungsplan und Vorkalkulation; Vorschau, PDF, Versand, Versionen, Preislistenabgleich | ja | `tests/angebote.test.ts`, Durchlauf Desktop/Smartphone |
| Rechnungen: Entwurf bearbeiten, Vorschau, bewusst ausstellen, PDF und XRechnung, Korrektur, Storno; Zahlungen zuordnen, Zahlungszusagen, Erinnerungen in Stufen; Auftragsreiter Finanzen | ja | `tests/rechnungen.test.ts`, Abnahme 7–9 im Browser, Desktop/Smartphone |
| Leistungskatalog und Pakete: Preise mit Gültigkeit und Vorschau der Auswirkung, Staffeln, Kundenpreise, Protokoll | ja | `tests/katalog.test.ts`, Abnahme 2 im Browser |
| Kundenakte: Übersicht, Kontakte mit Befugnissen, Marken, Rechnungsadressen, Zugänge, Wissen, Verlauf; Dublettenprüfung; Einladung ins Portal | ja | `tests/kunden.test.ts`, Durchlauf Desktop/Smartphone |
| Kundenportal: nächste Handlung zuerst, Auftrag, Briefing mit Zwischenspeichern und Rückfragen am Feld, Material, Zugänge, Konto; Vorschau als Kontakt | ja | `tests/portal.test.ts`, Abnahme 4 auf 390 px |
| Aufgaben in Liste, Board und Kalender; Abhängigkeiten, Checklisten, Meilensteine; Terminverschiebung als Vorschau mit Auswirkung auf Aufgaben, Meilensteine, Auslastung, Kundentermine und Abrechnung | ja | `tests/aufgaben.test.ts`, `e2e/aufgaben.cjs`, Desktop/Smartphone |
| Material: Anforderungen mit Prüfung und Ersatz, Zugänge ohne Passwörter, Briefing mit Rückfragen am Feld, Erinnerung nur an Offenes; Sprung aus „Heute“ genau zur blockierenden Anforderung | ja | `tests/material.test.ts`, `e2e/material.cjs` (Abnahme 13), Desktop/Smartphone |
| Dateien: Ablagen, Versionen, bewusst veröffentlichen und zurücknehmen, Downloadlinks mit Ablauf, Zählung und Widerruf | ja | `tests/dateien.test.ts`, `e2e/material.cjs` |
| Verlauf des Auftrags: Einträge, Nachrichten und eingehende E-Mails in einer Zeitleiste, Filter, Zusagen, Sichtbarkeit für den Kunden | ja | `e2e/material.cjs`, Desktop/Smartphone |
| Beträge in Verlaufstexten, Zusagen, Suchtreffern und Benachrichtigungen nur mit Finanzrecht | ja | `tests/verlaufssicht.test.ts`, Gegenprobe im Browser |
| Freigabecenter intern und im Portal: Versionen vergleichen, Anmerkungen am Punkt, Einzelentscheidungen, Korrekturrunden | ja | `tests/freigaben.test.ts` (Abnahme 5), `e2e/freigaben.cjs` |
| Umfang und Nachträge (intern und Portal), Team, Abschluss, Auftragsassistent, Auftrag anlegen | ja | `tests/nachtraege.test.ts`, `tests/auftragsassistent.test.ts`, `e2e/nachtraege.cjs` (Abnahme 6) |
| Vertrieb: Pipeline, Anfragen, öffentliches Anfrageformular, Gesprächsleitfäden, Auswertung, Angebot im Portal | ja | `tests/vertrieb.test.ts`, `e2e/vertrieb.cjs` |
| Finanzen II: Ausgaben mit Beleg, Projektertrag je Auftrag, Liquiditätsvorschau mit Annahmen, Buchhaltungsexport mit Belegprüfung, Zahlungsimport ohne Doppel, Rechnungen im Portal | ja | `tests/finanzen2.test.ts`, `e2e/finanzen2.cjs`, `docs/buchhaltung.md` |
| Google Ads: Stand, Kampagnenplan, Textwerkstatt mit Zeichengrenzen, Messung, Budget mit bewusster Bestätigung, Journal, Anfragequalität (auch im Portal); Werbedaten mit prüfbarem CSV-Import ohne Doppel | ja | `tests/google-ads.test.ts`, `tests/werbedaten.test.ts` (Abnahme 12), `e2e/google-ads.cjs` |
| Betreuung: Zeiträume, Kontingent, Zusatzbudget, Preisänderung mit Vorschau, Pausen, Kündigung, Schlussprüfung; Vertragsübersicht; Betreuung im Portal; Zeiterfassung mit Timer | ja | `tests/betreuung.test.ts` (Abnahme 3), `tests/zeiten.test.ts`, `e2e/betreuung.cjs` |
| Einstellungen: Agenturdaten als Entwurf mit Vorschau und Veröffentlichung, Nummernkreise, Arbeitszeiten und Feiertage, Benutzer mit Rollen, Einzelrechten und Einladung, Konto mit Zwei-Faktor-Anmeldung und Geräten, Testpostfach, Protokoll | ja | `tests/einstellungen.test.ts`, `e2e/einstellungen.cjs` |
| Meta Ads: Motive nach Station mit dem echten Bild, Varianten, Formate Feed/Story/Reel, Vorlage ins Freigabecenter, Creator und Nutzungsrechte, Testkalender, Nachschub, Ergebnisse neben dem Motiv | ja | `tests/meta-ads.test.ts` (Abnahme 5, vier Anzeigen), `e2e/meta-ads.cjs` |
| Website: Seiteninventar, Inhalte je Unterseite (Kunde liefert im Portal, Rückmeldung je Feld), Abschnitte und Meilensteine, Launch-Prüfliste mit Freigabe; Support-Tickets intern und im Portal mit Einstufung (Fehler, enthaltene Wartung, Zusatzleistung); Pflegeübersicht mit Verlängerungen | ja | `tests/website.test.ts`, `tests/support.test.ts`, `e2e/website.cjs` |
| Berichte: Kundenberichte aus Projektdaten mit Quelle, Zeitraum und Datenstand, Ereignisse, bewusste Veröffentlichung mit festgehaltenem Stand, Portal und PDF; Wochen- und Monatsupdates; Agenturauswertung mit Sprung in die Vorgänge | ja | `tests/berichte.test.ts`, `e2e/berichte.cjs` |
| Regeln und Integrationen: Regeln ändern, am Auftrag testen (ohne Wirkung), pausieren, Protokoll mit Wiederholung; Zeitgeber mit Sperre (`POST /api/cron/tick`); E-Mail-Versand mit Verbindungsprüfung und ehrlichem Stand; eingehende E-Mails (`POST /api/inbound/email`) mit Zuordnung; Werbekonten-Abruf nur mit Zugangsdaten | ja | `tests/regeln.test.ts`, `tests/eingang-email.test.ts`, `e2e/regeln.cjs` |
| Vorlagen: Entwurf → Test → Veröffentlichung mit Vergleich und Fassungsliste; laufende Aufträge behalten ihre Fassung, gezielte Übernahme mit Vorschau; Verbesserungsvorschläge aus abgeschlossenen Aufträgen; E-Mail-Vorlagen mit Platzhalterprüfung und Test-E-Mail | ja | `tests/vorlagen.test.ts` (Abnahme 14), `e2e/vorlagen.cjs` |
| Assistent: Versprochenes mit Quelle je Zeile, Gesprächsvorbereitung, Startprüfung, Notizen → Aufgabe oder Nachtragsentwurf (ohne Preis), Abschluss und Vorlagenhinweise – mit denselben Rechten wie die Oberfläche; KI-Zusammenfassung nur mit eingerichtetem Schlüssel, sonst „Nicht eingerichtet“ | ja | `tests/assistent.test.ts`, `e2e/assistent.cjs` |
| Dateirechte: Auftragsbestätigung nur mit Budget-/Rechnungsbefugnis bzw. Finanz-/Vertriebsrecht | ja | `tests/dateirechte.test.ts` |
| Rechte über direkte Adressen je Rolle (Seiten, Belege, Dateien, Suche) | ja | `e2e/rechte.cjs` |
| Belegvorschau als Blatt (derselbe Inhalt wie das PDF) | ja | Sichtprüfung Desktop/Smartphone |
| Bereichsnavigation Vertrieb, Finanzen, Berichte; Rahmen der Einstellungen | ja | – |
| Daten und Aufbewahrung: Kundenexport (ZIP mit CSV/JSON/Dateien, nur für die exportierende Person), Archiv für Aufträge und Kunden, Aufbewahrungsfristen mit Vorschau und bestätigtem Lauf, Offboarding von Kunden und Mitarbeitenden; Sicherung und Wiederherstellung per Skript; Verweisprüfung; Start- und Betriebsanleitung | ja | `tests/daten.test.ts`, `e2e/daten.cjs`, `scripts/check-links.cjs`, Wiederherstellung lokal durchgespielt (`docs/betrieb.md`) |

## In Arbeit


## Offen

- Archivierte Aufträge sind in der Auftragsliste ausgeblendet; „Heute“, Suche und Berichte
  filtern noch nicht nach dem Archiv.
- Anonymisierung eines Kunden ist nur am Protokolleintrag erkennbar (kein eigenes Feld).
- Bekannte Lücken im Umgesetzten: Fassungen einer Datei
  hängen über Ablage und Namen zusammen (keine eigene Verknüpfung im Datenmodell)
- Nicht gegen echte Dienste geprüft (brauchen Zugangsdaten): Abruf bei Google Ads und Meta
  (API-Version angenommen), SMTP-Versand im Echtbetrieb, Postfach-Webhook, KI-Zusammenfassung des Assistenten. GA4, Search Console
  und Kalender sind nicht angebunden und werden so angezeigt.
- Die Browserprüfungen (`e2e/*.cjs`) enthalten feste Termine rund um den Stichtag der Demodaten
  (Dezember 2026); mit fortschreitendem Kalender müssen einzelne Annahmen nachgezogen werden.
- Aufbewahrungsvorschau zeigt kurz nach Mitternacht gemischte Stichtage (UTC gegen Berlin) – reine Anzeige.
- Die gesperrte Schaltfläche „Preisänderung vorschlagen“ nennt den Grund nicht am Element
  (der offene Vorschlag steht direkt darunter).
