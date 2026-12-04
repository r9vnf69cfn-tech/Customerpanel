# Anbindungen an andere Systeme

Welche Anbindungen es gibt, was sie an echten Zugangsdaten brauchen und was mit den vorhandenen
Mitteln tatsächlich geprüft wurde. Eingerichtet und überwacht wird alles unter
**Einstellungen → Integrationen** (`/einstellungen/integrationen`, Recht „Integrationen verwalten“).

Grundsatz der Anwendung: Eine Anbindung heißt nur „verbunden“, wenn eine echte Prüfung gegen den
Anbieter zuletzt gelungen ist. Ohne Zugangsdaten steht dort „nicht eingerichtet“ mit dem, was fehlt.
Hinterlegte Geheimnisse werden mit `APP_SECRET` verschlüsselt in der Datenbank gespeichert, nie
wieder angezeigt und nie protokolliert.

## Übersicht

| Anbindung | Braucht | Ohne Zugangsdaten |
| --- | --- | --- |
| E-Mail-Versand (SMTP) | Server, Port, Benutzer, Passwort eines Mailanbieters; `APP_MODE=live`; Versand bewusst eingeschaltet | Testbetrieb: alle E-Mails bleiben im Testpostfach |
| Eingehende E-Mails | `INBOUND_EMAIL_SECRET`; ein Mailanbieter, der eingehende Nachrichten als Webhook an `POST /api/inbound/email` weiterreicht | Endpunkt antwortet 503; E-Mails werden von Hand als Verlaufseintrag erfasst |
| Google Ads (lesend) | Developer-Token, OAuth-Client-ID und -Secret, Refresh-Token mit Bereich `adwords`, ggf. Verwaltungskonto (MCC) | Werbedaten kommen per CSV-Import; die Konten zeigen „kein Zugang“ |
| Meta Ads (lesend) | Zugriffstoken eines Systemnutzers mit `ads_read` | wie oben: CSV-Import |
| KI-Assistent | `ANTHROPIC_API_KEY` in der Umgebung | Der Assistent arbeitet regelbasiert und kennzeichnet das |
| Zeitgeber | `CRON_SECRET` und ein regelmäßiger Aufruf von `POST /api/cron/tick` | zeitgesteuerte Regeln, Monatsläufe und Versand bleiben aus; die Integrationsseite meldet es |

Beide Werbeanbindungen lesen nur. Budgets, Kampagnen und Anzeigen werden nie über die Schnittstelle
geändert; Budgetänderungen sind in der Anwendung ein Plan mit bewusster Bestätigung und werden vom
Menschen im Werbekonto umgesetzt.

Nicht angebunden: Bankkonten (Zahlungen kommen per CSV-Import oder Handeingabe), Buchhaltungs­software
(es gibt den Buchhaltungsexport, siehe [`buchhaltung.md`](buchhaltung.md)), Kalender- und
Chat-Dienste, Tracking- und Analyse-Werkzeuge.

## Was tatsächlich geprüft wurde

In der Entwicklungsumgebung standen **keine echten Zugangsdaten** für SMTP, Google Ads, Meta oder
einen KI-Anbieter zur Verfügung, und es gibt dort keinen Mailanbieter, der Webhooks sendet.

| Anbindung | Geprüft | Nicht geprüft |
| --- | --- | --- |
| E-Mail-Versand | Ausgang und Testpostfach über alle Abläufe (Einladung, Angebot, Rechnung, Erinnerung) in Abnahmetests und Browserprüfungen; Ruhezeiten; keine doppelte Nachricht bei Wiederholung | Zustellung über einen echten SMTP-Server, SPF/DKIM, Verhalten bei Ablehnung durch den Empfänger |
| Eingehende E-Mails | Endpunkt mit Geheimnis, Zuordnung zu Kunde und Auftrag, keine Doppel bei gleicher Message-ID (`tests/eingang-email.test.ts`) | das Format eines konkreten Mailanbieters im Echtbetrieb |
| Google Ads, Meta Ads | CSV-Import mit Vorschau und Wiederholung ohne Doppel, fehlende Werte bleiben leer, fehlender Kontozugang wird gemeldet (`tests/werbedaten.test.ts`, `e2e/google-ads.cjs`); Abruf und Fehlerbehandlung gegen nachgestellte Antworten des Anbieters in den Tests | jeder Aufruf gegen die echten Schnittstellen von Google und Meta, Kontingente, Ablauf von Tokens |
| KI-Assistent | regelbasierte Arbeitsweise ohne Schlüssel | Antworten eines echten Modells |
| Zeitgeber | Lauf per Funktion und Endpunkt, Sperre gegen parallele Läufe, Wiederholung ohne Doppel (`tests/regeln.test.ts`, Abnahme 10) | Dauerbetrieb über Wochen mit einem äußeren Cron |

Vor dem Produktivbetrieb deshalb je Anbindung einmal mit echten Zugangsdaten prüfen: Zugang
hinterlegen, „Verbindung prüfen“ ausführen, bei SMTP eine Testmail an ein eigenes Postfach senden,
bei Werbekonten den ersten Abruf mit den Zahlen im Anbieterkonto vergleichen.

## Einrichten in Kürze

- **SMTP:** Einstellungen → Integrationen → E-Mail-Versand. Zugang eintragen, Verbindung prüfen,
  Testmail senden, dann den Versand einschalten. Zusätzlich `APP_MODE=live` setzen und die
  Anwendung neu starten.
- **Eingehende E-Mails:** `INBOUND_EMAIL_SECRET` setzen; beim Mailanbieter die Weiterleitung an
  `APP_URL/api/inbound/email` mit dem Kopf `x-inbound-secret` (oder `Authorization: Bearer …`)
  einrichten. Nicht zuordenbare Nachrichten warten unter „Eingang“ auf eine Entscheidung.
- **Google Ads / Meta:** Zugangsdaten unter Integrationen hinterlegen, Verbindung prüfen. Die
  Kundenkonten werden in der jeweiligen Auftragsakte mit ihrer Kontonummer verknüpft; der
  Zeitgeber ruft danach die Tageswerte ab.
- **Assistent:** `ANTHROPIC_API_KEY` in `.env`, Neustart.
- **Zeitgeber:** siehe [`betrieb.md`](betrieb.md), Abschnitt 4.
