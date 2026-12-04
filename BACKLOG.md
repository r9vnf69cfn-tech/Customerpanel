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
| Dateirechte: Auftragsbestätigung nur mit Budget-/Rechnungsbefugnis bzw. Finanz-/Vertriebsrecht | ja | `tests/dateirechte.test.ts` |
| Belegvorschau als Blatt (derselbe Inhalt wie das PDF) | ja | Sichtprüfung Desktop/Smartphone |
| Bereichsnavigation Vertrieb, Finanzen, Berichte; Rahmen der Einstellungen | ja | – |

## In Arbeit

- Etappe 2: Aufgaben in Liste, Board und Kalender mit Terminverschiebung als Vorschau · Material,
  Briefing, Zugänge, Rückfragen, Dateien, Verlauf · Freigabecenter intern und im Portal · Umfang und
  Nachträge (intern und Portal), Team, Abschluss, Auftragsassistent · Pipeline, Anfragen,
  Anfrageformular, Gesprächsleitfäden, Vertriebsauswertung, Angebotsportal

## Offen

- Etappe 3: Google Ads, Meta Ads, CSV-Import · Website, Support, Pflege · Betreuung, Verträge,
  Zeiten, Timer, Kontingente
- Etappe 4: Berichte und Agenturauswertung · Regeln, Integrationen, Zeitgeber, eingehende
  E-Mails, Assistent · Vorlagen (Entwurf → Test → Veröffentlichung) · Einstellungen (Agentur,
  Dokumente, Nummernkreise, Arbeitszeiten, Benutzer, Zwei-Faktor, Testpostfach, Protokoll, Daten) ·
  Ausgaben, Liquidität, Buchhaltungsexport, CSV-Import von Zahlungen · Sicherung,
  Wiederherstellung, Kundenexport, Archivierung, Offboarding
- Bekannte Lücken im Umgesetzten: Rechnungen im Portal (`/portal/rechnungen`) · Einladung ins
  Portal direkt beim Angebotsversand · Mitarbeiter-Einladung ohne Oberfläche · Beträge in
  Verlaufseinträgen der Auftragsakte für Rollen ohne Finanzrecht ausblenden · Reiter Ausgaben,
  Liquidität und Buchhaltungsexport sind verlinkt, aber noch nicht gebaut
- Abschluss: Abnahmetests 3, 5, 11, 12, 13, 14 · Browserdurchlauf der fünf Kernansichten ·
  Start- und Betriebsanleitung · Produktionsbuild
