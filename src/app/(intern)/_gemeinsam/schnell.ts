"use server";

import { z } from "zod";
import { assertOrderAccess, companyScope } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import { hasPermission } from "@/lib/permissions";
import { actionUser, type SessionUser } from "@/lib/session";
import { zBool, zDay, zHours, zMoney, zOptionalDay, zOptionalHours, zOptionalId, zOptionalMoney, zOptionalText, zText } from "@/lib/validation";
import { logActivity } from "@/server/activity";
import { openCents, recordPayment } from "@/server/billing";
import { createExpense, EXPENSE_CATEGORIES } from "@/server/expenses";
import { createTask } from "@/server/tasks";
import { ACTIVITY_TYPES, logTime } from "@/server/time";

// Schnellerfassung aus der Kopfleiste. Jede Aktion prüft Recht und Zugriff auf den gewählten
// Auftrag oder Kunden und ruft dann dieselbe Fachfunktion wie die ausführliche Oberfläche.

/** Bezug als „o:<Auftrag>“ oder „c:<Kunde>“. */
const zTarget = z
  .string({ error: "Bitte Auftrag oder Kunde wählen." })
  .trim()
  .regex(/^[oc]:[A-Za-z0-9_-]{1,64}$/, "Bitte Auftrag oder Kunde wählen.");
const zOptionalTarget = z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), zTarget.optional());

async function resolveTarget(user: SessionUser, target: string | undefined): Promise<{ orderId: string | null; companyId: string | null }> {
  if (!target) return { orderId: null, companyId: null };
  const id = target.slice(2);
  if (target.startsWith("o:")) {
    await assertOrderAccess(user, id);
    return { orderId: id, companyId: null };
  }
  const company = await db.company.findFirst({ where: { id, ...companyScope(user) }, select: { id: true } });
  if (!company) throw new ActionError("Dieser Kunde ist nicht vorhanden oder für Sie nicht freigeschaltet.", { target: "Bitte neu wählen." });
  return { orderId: null, companyId: company.id };
}

export const captureCallAction = formAction(
  z.object({ target: zTarget, partner: zOptionalText(120), note: zText(4000, "Bitte notieren Sie, worum es ging."), commitment: zOptionalText(200), commitmentDue: zOptionalDay }),
  async (data) => {
    const user = await actionUser();
    const ref = await resolveTarget(user, data.target);
    await logActivity({ type: "CALL", title: data.partner ? `Telefonat mit ${data.partner}` : "Telefonnotiz", body: data.note, ...ref, authorUserId: user.id, authorLabel: user.name });
    if (data.commitment) {
      if (!data.commitmentDue) throw new ActionError("Bis wann gilt die Zusage?", { commitmentDue: "Bitte ein Datum angeben." });
      await logActivity({ type: "COMMITMENT", title: data.commitment, body: data.partner ? `Zugesagt im Telefonat mit ${data.partner}.` : "Zugesagt am Telefon.", ...ref, authorUserId: user.id, authorLabel: user.name, ownerUserId: user.id, dueDate: data.commitmentDue });
    }
    return { message: data.commitment ? "Telefonnotiz und Zusage gespeichert." : "Telefonnotiz gespeichert." };
  },
);

export const captureRequestAction = formAction(z.object({ target: zTarget, from: zOptionalText(120), request: zText(4000, "Bitte beschreiben Sie den Wunsch.") }), async (data) => {
  const user = await actionUser();
  const ref = await resolveTarget(user, data.target);
  await logActivity({ type: "CUSTOMER_REQUEST", title: data.from ? `Kundenwunsch von ${data.from}` : "Kundenwunsch", body: data.request, ...ref, authorUserId: user.id, authorLabel: user.name });
  return { message: "Kundenwunsch im Verlauf festgehalten." };
});

export const captureTaskAction = formAction(
  z.object({ title: zText(200, "Bitte die Aufgabe benennen."), target: zOptionalTarget, assigneeId: zOptionalId, dueDate: zOptionalDay, estimate: zOptionalHours, description: zOptionalText(4000) }),
  async (data) => {
    const user = await actionUser();
    if (data.target?.startsWith("c:")) throw new ActionError("Aufgaben gehören zu einem Auftrag oder sind intern.", { target: "Bitte einen Auftrag wählen oder das Feld leer lassen." });
    const ref = await resolveTarget(user, data.target);
    const assigneeId = data.assigneeId ?? user.id;
    if (assigneeId !== user.id) {
      if (!hasPermission(user, "tasks.manage")) throw new ActionError("Aufgaben für andere Personen dürfen Sie nicht anlegen.", { assigneeId: "Bitte sich selbst wählen." });
      const assignee = await db.user.findFirst({ where: { id: assigneeId, active: true, role: { not: "CLIENT" } }, select: { id: true } });
      if (!assignee) throw new ActionError("Diese Person wurde nicht gefunden.", { assigneeId: "Bitte neu wählen." });
    }
    const task = await createTask({ title: data.title, description: data.description ?? "", orderId: ref.orderId, assigneeId, dueDate: data.dueDate, estimateMinutes: data.estimate }, { userId: user.id, label: user.name });
    return { message: `Aufgabe angelegt: ${task.title}` };
  },
);

export const captureTimeAction = formAction(
  z.object({ target: zOptionalTarget, date: zDay, minutes: zHours, kind: z.enum(["BILLABLE", "INTERNAL", "GOODWILL"]), activityType: z.enum(ACTIVITY_TYPES), description: zText(500, "Bitte beschreiben Sie kurz, woran gearbeitet wurde.") }),
  async (data) => {
    const user = await actionUser("time.track");
    const ref = await resolveTarget(user, data.target);
    await logTime({ userId: user.id, date: data.date, minutes: data.minutes, description: data.description, kind: data.kind, activityType: data.activityType, orderId: ref.orderId, companyId: ref.companyId }, { userId: user.id, label: user.name });
    return { message: "Zeit gebucht." };
  },
);

export const captureExpenseAction = formAction(
  z.object({ vendor: zText(160, "Bitte den Lieferanten angeben."), category: z.enum(EXPENSE_CATEGORIES), date: zDay, net: zMoney, tax: zOptionalMoney, vendorInvoiceNo: zOptionalText(80), target: zOptionalTarget, rebillable: zBool, description: zOptionalText(1000) }),
  async (data) => {
    const user = await actionUser("finance.prepare");
    const ref = await resolveTarget(user, data.target);
    await createExpense({ vendor: data.vendor, category: data.category, date: data.date, netCents: data.net, taxCents: data.tax ?? 0, vendorInvoiceNo: data.vendorInvoiceNo, orderId: ref.orderId, companyId: ref.companyId, rebillable: data.rebillable, description: data.description ?? "" }, { userId: user.id, label: user.name });
    return { message: `Ausgabe erfasst: ${formatMoney(data.net)} netto.` };
  },
);

export const capturePaymentAction = formAction(
  z.object({ receivedOn: zDay, amount: zMoney, payerName: zOptionalText(160), reference: zOptionalText(200), invoiceId: zOptionalId }),
  async (data) => {
    const user = await actionUser("finance.finalize");
    let allocations: { invoiceId: string; amountCents: number }[] = [];
    let companyId: string | null = null;
    let number: string | null = null;
    if (data.invoiceId) {
      const invoice = await db.invoice.findUnique({ where: { id: data.invoiceId }, select: { id: true, number: true, companyId: true, grossCents: true, paidCents: true, creditedCents: true, status: true, type: true } });
      if (!invoice) throw new ActionError("Die Rechnung wurde nicht gefunden.", { invoiceId: "Bitte neu wählen." });
      const open = openCents(invoice);
      if (open <= 0) throw new ActionError("Diese Rechnung ist nicht mehr offen.", { invoiceId: "Bitte eine offene Rechnung wählen." });
      allocations = [{ invoiceId: invoice.id, amountCents: Math.min(open, data.amount) }];
      companyId = invoice.companyId;
      number = invoice.number;
    }
    await recordPayment({ receivedOn: data.receivedOn, amountCents: data.amount, payerName: data.payerName ?? undefined, reference: data.reference ?? undefined, companyId, allocations }, { userId: user.id, label: user.name });
    const allocated = allocations[0]?.amountCents ?? 0;
    const rest = data.amount - allocated;
    if (!number) return { message: `Zahlungseingang über ${formatMoney(data.amount)} gebucht – noch keiner Rechnung zugeordnet.` };
    return { message: rest > 0 ? `${formatMoney(allocated)} auf ${number} gebucht, ${formatMoney(rest)} sind noch nicht zugeordnet.` : `${formatMoney(allocated)} auf ${number} gebucht.` };
  },
);
