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
| Auftragsliste mit Filtern und gespeicherten Ansichten | ja | Sichtprüfung Desktop/Smartphone |
| Auftragsakte: Kopf, aktueller Arbeitsschritt, Übersicht | ja | Sichtprüfung Desktop/Smartphone |

## Offen

Siehe Abschnitte unten – wird je Etappe fortgeschrieben.
