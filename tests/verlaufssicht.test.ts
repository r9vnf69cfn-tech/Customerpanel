import { describe, expect, it } from "vitest";
import { redactEntries, redactEntry, redactText, seesAmounts } from "@/lib/activity-view";
import type { RoleKey } from "@/lib/permissions";

// Verlaufstexte ohne Finanzrecht: Der Vorgang bleibt lesbar, interne Beträge nicht.

const viewer = (role: RoleKey, id = "u1", extra: string[] = []) => ({ id, role, extraPermissions: extra, deniedPermissions: [] as string[] });

const reminder = { title: "2. Mahnung zu RE-2026-0003", body: "Offen: 713,60 €.", linkUrl: "/finanzen/rechnungen/abc", linkLabel: "Rechnung öffnen", authorUserId: "buch" };
const offer = { title: "Angebot AN-2026-0002 angenommen", body: "Bestätigter Betrag 5.712,00 € brutto.", linkUrl: "/vertrieb/angebote/q1", linkLabel: "Angebot öffnen", authorUserId: null };
const note = { title: "Anruf von Frau Hofstetter", body: "Sie fragt, ob die Karriere-Seite für 480 € noch in diesem Jahr möglich ist. Budget bis 1.500,00 EUR.", linkUrl: null, linkLabel: null, authorUserId: "lead" };
const plain = { title: "Material geprüft: Texte je Unterseite", body: "Alle sechs Texte liegen vor.", linkUrl: "/auftraege/o1/material", linkLabel: "Material ansehen", authorUserId: "staff" };

describe("Verlaufstexte nach Rolle", () => {
  it("lässt mit Finanz- und Vertriebsrecht alles unverändert", () => {
    const owner = viewer("OWNER");
    expect(seesAmounts(owner)).toBe(true);
    const items = [reminder, offer, note, plain];
    expect(redactEntries(owner, items)).toBe(items);
    expect(redactText(owner, "Zahlungszusage über 500,00 €")).toBe("Zahlungszusage über 500,00 €");
  });

  it("zeigt Mitarbeit und Freelancer den Vorgang ohne Beträge und ohne Links in gesperrte Bereiche", () => {
    for (const role of ["STAFF", "FREELANCER"] as const) {
      const who = viewer(role);
      expect(seesAmounts(who)).toBe(false);
      // Einträge aus Abrechnung und Vertrieb: Titel bleibt, Text mit Beträgen und Link entfallen.
      expect(redactEntry(who, reminder)).toMatchObject({ title: "2. Mahnung zu RE-2026-0003", body: "", linkUrl: null, linkLabel: null });
      expect(redactEntry(who, offer)).toMatchObject({ title: "Angebot AN-2026-0002 angenommen", body: "", linkUrl: null });
      // Notizen: Text bleibt lesbar, Beträge sind ausgelassen.
      const shown = redactEntry(who, note);
      expect(shown.body).toBe("Sie fragt, ob die Karriere-Seite für (Betrag) noch in diesem Jahr möglich ist. Budget bis (Betrag).");
      expect(shown.title).toBe(note.title);
      // Einträge ohne Beträge bleiben dieselben – samt Link in den Auftrag.
      expect(redactEntry(who, plain)).toBe(plain);
      expect(redactText(who, "Zahlungszusage zu RE-2026-0003 über 500 €")).toBe("Zahlungszusage zu RE-2026-0003 über (Betrag)");
      expect(redactText(who, "Sechs Unterseiten, 2 Korrekturrunden, Launch am 11.01.2027")).toBe("Sechs Unterseiten, 2 Korrekturrunden, Launch am 11.01.2027");
      expect(redactText(who, "Nachtrag über 480 Euro, monatlich 650,00\u00a0€")).toBe("Nachtrag über (Betrag), monatlich (Betrag)");
    }
  });

  it("lässt eigene Einträge so, wie man sie geschrieben hat", () => {
    const lea = viewer("STAFF", "lead");
    expect(redactEntry(lea, note).body).toBe(note.body);
    // Der Link in einen gesperrten Bereich entfällt auch beim eigenen Eintrag.
    expect(redactEntry(viewer("STAFF", "buch"), reminder)).toMatchObject({ body: reminder.body, linkUrl: null });
  });

  it("trennt Finanz- und Vertriebsrecht", () => {
    // Buchhaltung: sieht Beträge, aber keinen Vertrieb – der Link zum Angebot entfällt, der Text bleibt.
    const accounting = viewer("ACCOUNTING");
    expect(redactEntry(accounting, offer)).toMatchObject({ body: offer.body, linkUrl: null, linkLabel: null });
    expect(redactEntry(accounting, reminder)).toBe(reminder);
    // Zusatzrecht „Finanzen ansehen“ hebt die Auslassung auf.
    const staffPlus = viewer("STAFF", "x", ["finance.view"]);
    expect(redactEntry(staffPlus, note).body).toBe(note.body);
    expect(redactEntry(staffPlus, reminder).linkUrl).toBe(reminder.linkUrl);
  });

  it("behandelt fehlende Texte und fehlende Anmeldung", () => {
    expect(redactEntry(viewer("STAFF"), { title: "Entscheidung: Paket M für 4.800,00 €", body: null }).title).toBe("Entscheidung: Paket M für (Betrag)");
    expect(redactText(null, "Rest 12,50 €")).toBe("Rest (Betrag)");
  });
});
