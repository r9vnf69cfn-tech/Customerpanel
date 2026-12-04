"use server";

import { z } from "zod";
import { formAction } from "@/lib/action";
import { assertCompanyAccess, assertOrderAccess } from "@/lib/access";
import { ActionError } from "@/lib/errors";
import { actionUser } from "@/lib/session";
import { zBool, zId, zInt, zOptionalId } from "@/lib/validation";
import { archiveCompany } from "@/server/customers";
import { createCustomerExport, discardExportFile } from "@/server/data-export";
import {
  archiveOrder,
  cancelCustomerOffboarding,
  completeCustomerOffboarding,
  completeStaffOffboarding,
  handOverWork,
  restoreArchivedCompany,
  restoreOrder,
  RETENTION_LIMITS,
  RETENTION_RULES,
  revokeCustomerPortalAccess,
  runRetention,
  saveRetention,
  startCustomerOffboarding,
  type RetentionRule,
} from "@/server/retention";

// Jede Aktion prüft das Recht und den Zugriff auf genau den betroffenen Kunden oder Auftrag.
// Die Fachlogik steht in src/server/data-export.ts und src/server/retention.ts.

const actorOf = (user: { id: string; name: string }) => ({ userId: user.id, label: user.name });

// ── Export ──────────────────────────────────────────────────────────────────

export const createCustomerExportAction = formAction(z.object({ companyId: zId, internal: zBool, files: zBool }), async (data) => {
  const user = await actionUser("data.export");
  await assertCompanyAccess(user, data.companyId);
  const { file, summary } = await createCustomerExport({ companyId: data.companyId, internal: data.internal, files: data.files }, actorOf(user));
  return {
    message: `Export für ${summary.companyName} erstellt. Sie finden die Datei unter „Erstellte Exporte“.${summary.missingFiles ? ` ${summary.missingFiles} Datei(en) fehlen im Speicher.` : ""}`,
    data: { fileId: file.id },
  };
});

export const discardExportAction = formAction(z.object({ fileId: zId }), async (data) => {
  const user = await actionUser("data.export");
  const result = await discardExportFile(data.fileId, actorOf(user));
  return { message: result.changed ? "Exportdatei gelöscht. Der Protokolleintrag bleibt." : "Die Datei war bereits gelöscht." };
});

// ── Archiv ──────────────────────────────────────────────────────────────────

export const archiveCompanyAction = formAction(z.object({ companyId: zId }), async (data) => {
  const user = await actionUser("data.export", "settings.agency");
  await assertCompanyAccess(user, data.companyId);
  const company = await archiveCompany(data.companyId, actorOf(user));
  return { message: `${company.name} ist archiviert. Nichts wurde gelöscht.` };
});

export const restoreCompanyAction = formAction(z.object({ companyId: zId }), async (data) => {
  const user = await actionUser("data.export", "settings.agency");
  await assertCompanyAccess(user, data.companyId);
  const company = await restoreArchivedCompany(data.companyId, actorOf(user));
  return { message: `${company.name} ist wieder in der Kundenliste.` };
});

export const archiveOrderAction = formAction(z.object({ orderId: zId }), async (data) => {
  const user = await actionUser("data.export", "settings.agency");
  await assertOrderAccess(user, data.orderId);
  const result = await archiveOrder(data.orderId, actorOf(user));
  return { message: result.changed ? "Auftrag archiviert. Nichts wurde gelöscht." : "Der Auftrag war bereits archiviert." };
});

export const restoreOrderAction = formAction(z.object({ orderId: zId }), async (data) => {
  const user = await actionUser("data.export", "settings.agency");
  await assertOrderAccess(user, data.orderId);
  const result = await restoreOrder(data.orderId, actorOf(user));
  return { message: result.changed ? "Auftrag steht wieder in den Listen." : "Der Auftrag war nicht archiviert." };
});

// ── Aufbewahrung ────────────────────────────────────────────────────────────

const limit = (key: keyof typeof RETENTION_LIMITS) => zInt(RETENTION_LIMITS[key].min, RETENTION_LIMITS[key].max);

export const saveRetentionAction = formAction(
  z.object({ documentYears: limit("documentYears"), projectFileYears: limit("projectFileYears"), leadMonths: limit("leadMonths"), outboxDays: limit("outboxDays"), exportDays: limit("exportDays") }),
  async (data) => {
    const user = await actionUser("settings.agency");
    const result = await saveRetention(data, actorOf(user));
    return { message: result.changed ? "Fristen gespeichert. Gelöscht wird erst mit einem bestätigten Lauf." : "Keine Änderung." };
  },
);

const zCount = z.preprocess((v) => (v === "" || v == null ? undefined : v), z.coerce.number().int().min(0).optional());

export const runRetentionAction = formAction(
  z.object({
    rules: z.preprocess((v) => (Array.isArray(v) ? v : v ? [v] : []), z.array(z.enum(RETENTION_RULES)).min(1, "Bitte wählen Sie mindestens eine Regel aus.")),
    confirmed: zBool,
    expected_files: zCount,
    expected_leads: zCount,
    expected_outbox: zCount,
    expected_exports: zCount,
    expected_customers: zCount,
  }),
  async (data) => {
    const user = await actionUser("settings.agency");
    if (!data.confirmed) throw new ActionError("Bitte bestätigen Sie, dass Sie die Vorschau geprüft haben.", { confirmed: "Bestätigung fehlt." });
    const expected: Partial<Record<RetentionRule, number>> = { files: data.expected_files, leads: data.expected_leads, outbox: data.expected_outbox, exports: data.expected_exports, customers: data.expected_customers };
    const result = await runRetention({ rules: data.rules, expected }, actorOf(user));
    return { message: result.total === 0 ? "Lauf bestätigt – es war nichts fällig." : `Lauf abgeschlossen: ${result.counts.files} Dateien, ${result.counts.leads} Anfragen, ${result.counts.outbox} E-Mails, ${result.counts.exports} Exportdateien, ${result.counts.customers} Kunden.` };
  },
);

// ── Offboarding Kunde ───────────────────────────────────────────────────────

export const startCustomerOffboardingAction = formAction(z.object({ companyId: zId }), async (data) => {
  const user = await actionUser("settings.agency");
  await assertCompanyAccess(user, data.companyId);
  const result = await startCustomerOffboarding(data.companyId, actorOf(user));
  return { message: result.changed ? "Offboarding begonnen. Die Schritte der Prüfliste sind jetzt freigeschaltet." : "Das Offboarding läuft bereits." };
});

export const cancelCustomerOffboardingAction = formAction(z.object({ companyId: zId }), async (data) => {
  const user = await actionUser("settings.agency");
  await assertCompanyAccess(user, data.companyId);
  const result = await cancelCustomerOffboarding(data.companyId, actorOf(user));
  return { message: result.changed ? "Offboarding abgebrochen." : "Es lief kein Offboarding." };
});

export const revokePortalAccessAction = formAction(z.object({ companyId: zId }), async (data) => {
  const user = await actionUser("settings.agency");
  await assertCompanyAccess(user, data.companyId);
  const result = await revokeCustomerPortalAccess(data.companyId, actorOf(user));
  return { message: result.locked + result.invitations === 0 ? "Es gab keine aktiven Zugänge." : `${result.locked} ${result.locked === 1 ? "Zugang" : "Zugänge"} gesperrt, ${result.invitations} ${result.invitations === 1 ? "Einladung" : "Einladungen"} zurückgezogen.` };
});

export const completeCustomerOffboardingAction = formAction(z.object({ companyId: zId, acceptOpenInvoices: zBool }), async (data) => {
  const user = await actionUser("settings.agency");
  await assertCompanyAccess(user, data.companyId);
  const result = await completeCustomerOffboarding({ companyId: data.companyId, acceptOpenInvoices: data.acceptOpenInvoices }, actorOf(user));
  return { message: result.changed ? "Offboarding abgeschlossen. Der Kunde ist archiviert." : "Der Kunde war bereits archiviert." };
});

// ── Offboarding Mitarbeitende ───────────────────────────────────────────────

export const handOverWorkAction = formAction(z.object({ fromUserId: zId, toUserId: zOptionalId }), async (data) => {
  const user = await actionUser("settings.users");
  if (!data.toUserId) throw new ActionError("Bitte wählen Sie, wer übernimmt.", { toUserId: "Bitte eine Person wählen." });
  const counts = await handOverWork({ fromUserId: data.fromUserId, toUserId: data.toUserId }, actorOf(user));
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return { message: total === 0 ? "Es war nichts zu übergeben." : `Übergeben: ${counts.tasks} Aufgaben, ${counts.orders} Aufträge, ${counts.companies} Kunden, ${counts.leads + counts.contracts + counts.tickets + counts.commitments + counts.nextSteps} weitere Zuständigkeiten.` };
});

export const completeStaffOffboardingAction = formAction(z.object({ userId: zId }), async (data) => {
  const user = await actionUser("settings.users");
  const result = await completeStaffOffboarding({ userId: data.userId }, actorOf(user));
  return { message: result.changed ? "Konto gesperrt. Laufende Sitzungen sind beendet." : "Das Konto war bereits gesperrt." };
});
