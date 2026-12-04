"use server";

import { z } from "zod";
import { assertCompanyAccess } from "@/lib/access";
import { formAction } from "@/lib/action";
import { actionUser, can } from "@/lib/session";
import { zDay, zId, zInt, zOptionalId, zText } from "@/lib/validation";
import { PAYMENT_PLAN_CHOICES, createManualOrder, paymentPlanFromChoice } from "@/server/order-admin";

// Auftragsassistent: legt einen Auftrag ohne Angebot an. Die Auswahl kommt aus dem Formular,
// geprüft und bepreist wird sie in der Fachfunktion – mit denselben Regeln wie die Vorschau.

const zItem = z.object({
  serviceId: z.string().min(1).max(64),
  quantityMilli: z.number().int().positive().max(1_000_000_000).nullable(),
  unitPriceCents: z.number().int().min(0).max(100_000_000_00).nullable(),
  discountBp: z.number().int().min(0).max(10000).nullable(),
});

const zItems = z
  .string({ error: "Bitte wählen Sie mindestens eine Leistung." })
  .max(20000)
  .transform((raw, ctx) => {
    try {
      return z.array(zItem).min(1).max(40).parse(JSON.parse(raw));
    } catch {
      ctx.addIssue({ code: "custom", message: "Bitte wählen Sie mindestens eine Leistung." });
      return z.NEVER;
    }
  });

export const createOrderAction = formAction(
  z.object({
    companyId: zId,
    title: zText(160, "Bitte geben Sie dem Auftrag einen Titel."),
    startDate: zDay,
    leadUserId: zOptionalId,
    primaryContactId: zOptionalId,
    items: zItems,
    plan: z.enum(PAYMENT_PLAN_CHOICES),
    deposit: zInt(1, 99),
  }),
  async (data) => {
    const user = await actionUser("orders.manage");
    await assertCompanyAccess(user, data.companyId);
    // Abweichende Preise und Rabatte darf nur festlegen, wer die Finanzen sieht.
    const mayPrice = can(user, "finance.view");
    const order = await createManualOrder(
      {
        companyId: data.companyId,
        title: data.title,
        startDate: data.startDate,
        leadUserId: data.leadUserId ?? null,
        primaryContactId: data.primaryContactId ?? null,
        items: data.items.map((item) => ({ serviceId: item.serviceId, quantityMilli: item.quantityMilli, unitPriceCents: mayPrice ? item.unitPriceCents : null, discountBp: mayPrice ? item.discountBp : null })),
        paymentPlan: paymentPlanFromChoice(data.plan, data.deposit),
      },
      { userId: user.id, label: user.name },
    );
    return { message: `Auftrag ${order.number} angelegt.`, redirectTo: `/auftraege/${order.id}` };
  },
);
