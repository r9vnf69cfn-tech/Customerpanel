"use server";

import { z } from "zod";
import { dataAction, formAction } from "@/lib/action";
import { today } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import { actionUser, ActionError, can, type SessionUser } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import {
  zBool,
  zId,
  zInt,
  zMoney,
  zNullableText,
  zOptionalDay,
  zOptionalHours,
  zOptionalId,
  zOptionalInt,
  zOptionalMoney,
  zOptionalText,
  zPercent,
  zQuantity,
  zStringList,
  zText,
  zVersion,
} from "@/lib/validation";
import { inviteContact } from "@/server/invitations";
import { createOrderFromQuote } from "@/server/orders";
import {
  acceptQuote,
  addFreeItem,
  addPackage,
  addServiceItem,
  adoptPriceList,
  answerQuoteQuestion,
  createNewVersion,
  declineQuote,
  discardDraftVersion,
  duplicateItem,
  moveItem,
  removeItem,
  resetItemPrice,
  sendQuote,
  updateItem,
  updateVersion,
  withdrawQuote,
  type ItemPatch,
} from "@/server/quotes";
import type { PaymentPlanStep } from "@/server/template-types";
import { assertQuoteAccess } from "../data";

// Aktionen des Angebotseditors. Jede Aktion prüft das Recht und den Zugriff auf genau dieses
// Angebot, bevor sie die Fachfunktion aufruft. IDs aus dem Browser sind kein Zugriffsnachweis.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

/** Recht „Vertrieb bearbeiten“ und Zugriff auf das Angebot, zu dem die Fassung gehört. */
async function editorOfVersion(versionId: string) {
  const user = await actionUser("sales.manage");
  const version = await db.quoteVersion.findUnique({ where: { id: versionId }, select: { id: true, quoteId: true, versionNo: true } });
  if (!version) throw new ActionError("Das Angebot wurde nicht gefunden.");
  await assertQuoteAccess(user, version.quoteId);
  return { user, version };
}

async function editorOfItem(itemId: string) {
  const user = await actionUser("sales.manage");
  const item = await db.quoteItem.findUnique({ where: { id: itemId }, select: { id: true, title: true, costKind: true, quoteVersion: { select: { id: true, quoteId: true } } } });
  if (!item) throw new ActionError("Die Position wurde nicht gefunden. Möglicherweise wurde sie inzwischen entfernt.");
  await assertQuoteAccess(user, item.quoteVersion.quoteId);
  return { user, item };
}

// ── Positionen: einzelne Zellen ─────────────────────────────────────────────

const ITEM_FIELDS = {
  title: { key: "title", schema: zText(200, "Bitte eine Bezeichnung angeben.") },
  description: { key: "description", schema: zOptionalText(4000) },
  quantity: { key: "quantityMilli", schema: zQuantity },
  unit: { key: "unit", schema: zText(40, "Bitte eine Einheit angeben.") },
  unitPrice: { key: "unitPriceCents", schema: zMoney },
  discount: { key: "discountBp", schema: zPercent(10000) },
  taxRate: { key: "taxRateBp", schema: zPercent(10000) },
  isOptional: { key: "isOptional", schema: zBool },
  optionGroup: { key: "optionGroup", schema: zNullableText(60) },
  selected: { key: "selected", schema: zBool },
  termMonths: { key: "termMonths", schema: zOptionalInt(1, 120) },
  includedRevisions: { key: "includedRevisions", schema: zInt(0, 50) },
  mediaPayer: { key: "mediaPayer", schema: z.enum(["CLIENT_DIRECT", "VIA_AGENCY"], { error: "Bitte den Zahlweg wählen." }) },
  // Vorkalkulation – nur mit dem Recht „Kalkulation ansehen“.
  plannedHours: { key: "plannedMinutes", schema: zOptionalHours },
  costRate: { key: "internalCostRateCents", schema: zOptionalMoney },
  externalCost: { key: "expectedExternalCostCents", schema: zOptionalMoney },
} as const satisfies Record<string, { key: keyof ItemPatch; schema: z.ZodType }>;

const COSTING_FIELDS: readonly string[] = ["plannedHours", "costRate", "externalCost"];

const zRaw = z.union([z.string().max(6000), z.number().int(), z.boolean(), z.null()]);

/** Speichert eine einzelne Angabe einer Position (beim Verlassen des Felds). */
export const saveItemFieldAction = dataAction(
  z.object({
    itemId: zId,
    field: z.enum(Object.keys(ITEM_FIELDS) as [keyof typeof ITEM_FIELDS, ...(keyof typeof ITEM_FIELDS)[]]),
    value: z.union([z.string().max(6000), z.boolean()]),
    /** Stand der Angabe, wie er im Browser vorlag (Festkommawert bzw. Text). */
    before: zRaw.optional(),
    version: z.number().int().optional(),
  }),
  async (data): Promise<{ data: { lockVersion: number } }> => {
    const { user, item } = await editorOfItem(data.itemId);
    if (COSTING_FIELDS.includes(data.field) && !can(user, "finance.margins")) throw new ActionError("Die Vorkalkulation dürfen Sie nicht ändern.");
    if (data.field === "mediaPayer" && item.costKind !== "MEDIA_BUDGET") throw new ActionError("Der Zahlweg gilt nur für Werbebudget.");
    const field = ITEM_FIELDS[data.field];
    const value = field.schema.parse(data.value);
    const patch = { [field.key]: value } as ItemPatch;
    const before = data.before === undefined ? null : ({ [field.key]: data.before } as ItemPatch);
    await updateItem({ itemId: item.id, patch, expectedVersion: data.version, before }, actor(user));
    const version = await db.quoteVersion.findUnique({ where: { id: item.quoteVersion.id }, select: { lockVersion: true } });
    return { data: { lockVersion: version?.lockVersion ?? (data.version ?? 0) + 1 } };
  },
);

/** Zeilenaktionen: verschieben, kopieren, entfernen, Preis auf die Liste zurücksetzen. */
export const itemRowAction = dataAction(z.object({ itemId: zId, op: z.enum(["up", "down", "duplicate", "remove", "resetPrice"]) }), async (data) => {
  const { user, item } = await editorOfItem(data.itemId);
  if (data.op === "up" || data.op === "down") {
    await moveItem(item.id, data.op, actor(user), { withinGroup: true });
    return;
  }
  if (data.op === "duplicate") {
    await duplicateItem(item.id, actor(user));
    return { message: `„${item.title}“ kopiert.` };
  }
  if (data.op === "remove") {
    await removeItem(item.id, actor(user));
    return { message: `„${item.title}“ entfernt.` };
  }
  const updated = await resetItemPrice(item.id, actor(user));
  return { message: `Preis zurückgesetzt auf ${formatMoney(updated.unitPriceCents)}.` };
});

// ── Positionen hinzufügen ───────────────────────────────────────────────────

export const addServiceItemAction = formAction(z.object({ versionId: zId, serviceId: zId }), async (data) => {
  const { user, version } = await editorOfVersion(data.versionId);
  const item = await addServiceItem({ versionId: version.id, serviceId: data.serviceId }, actor(user));
  return { message: `„${item.title}“ hinzugefügt.` };
});

export const addPackageAction = formAction(z.object({ versionId: zId, packageId: zId }), async (data) => {
  const { user, version } = await editorOfVersion(data.versionId);
  const pkg = await addPackage({ versionId: version.id, packageId: data.packageId }, actor(user));
  return { message: `Paket „${pkg.name}“ mit ${pkg.items.length} ${pkg.items.length === 1 ? "Position" : "Positionen"} eingefügt.` };
});

export const addFreeItemAction = formAction(
  z.object({
    versionId: zId,
    title: zText(200, "Bitte eine Bezeichnung angeben."),
    kind: z.enum(["FEE", "THIRD_PARTY", "MEDIA_DIRECT", "MEDIA_AGENCY"], { error: "Bitte die Art wählen." }),
    billing: z.enum(["ONE_TIME", "MONTHLY"], { error: "Bitte die Abrechnung wählen." }),
    unitPrice: zOptionalMoney,
  }),
  async (data) => {
    const { user, version } = await editorOfVersion(data.versionId);
    const media = data.kind === "MEDIA_DIRECT" || data.kind === "MEDIA_AGENCY";
    const item = await addFreeItem(
      { versionId: version.id, title: data.title, billing: data.billing, costKind: media ? "MEDIA_BUDGET" : data.kind === "THIRD_PARTY" ? "THIRD_PARTY" : "FEE", mediaPayer: media ? (data.kind === "MEDIA_AGENCY" ? "VIA_AGENCY" : "CLIENT_DIRECT") : null },
      actor(user),
    );
    if (data.unitPrice) await updateItem({ itemId: item.id, patch: { unitPriceCents: data.unitPrice } }, actor(user));
    return { message: `„${item.title}“ hinzugefügt.` };
  },
);

// ── Konditionen ─────────────────────────────────────────────────────────────

const TRIGGERS = ["ORDER_START", "MILESTONE", "DATE", "COMPLETION"] as const;

export const saveConditionsAction = formAction(
  z.object({
    versionId: zId,
    version: zVersion,
    title: zText(160, "Bitte einen Titel angeben."),
    contactId: zOptionalId,
    ownerId: zOptionalId,
    validUntil: zOptionalDay,
    desiredStart: zOptionalDay,
    paymentTermDays: zInt(0, 120),
    intro: zOptionalText(4000),
    outro: zOptionalText(4000),
    internalNote: zNullableText(4000),
    planLabel: zStringList,
    planPercent: zStringList,
    planTrigger: zStringList,
    planMilestone: zStringList,
    planOffset: zStringList,
  }),
  async (data) => {
    const { user, version } = await editorOfVersion(data.versionId);
    if (!data.validUntil) throw new ActionError("Bitte geben Sie an, bis wann das Angebot gilt.", { validUntil: "Bitte ein Datum angeben." });
    const agency = await getAgency();
    if (data.validUntil < today(agency.timezone)) throw new ActionError("Die Gültigkeit liegt in der Vergangenheit.", { validUntil: "Bitte ein Datum ab heute wählen." });

    const plan: PaymentPlanStep[] = [];
    for (let i = 0; i < data.planLabel.length; i++) {
      const label = data.planLabel[i].trim();
      const rawPercent = (data.planPercent[i] ?? "").trim();
      if (!label && !rawPercent) continue;
      const row = `Zahlungsplan, Zeile ${i + 1}`;
      if (!label) throw new ActionError(`${row}: Bitte eine Bezeichnung angeben.`, { paymentPlan: "Eine Zeile hat keine Bezeichnung." });
      const percent = zPercent(10000).safeParse(rawPercent);
      if (!percent.success || percent.data <= 0) throw new ActionError(`${row}: Bitte einen Anteil zwischen 0 und 100 % angeben.`, { paymentPlan: "Ein Anteil fehlt oder ist ungültig." });
      const trigger = TRIGGERS.find((t) => t === data.planTrigger[i]);
      if (!trigger) throw new ActionError(`${row}: Bitte wählen Sie, wann der Betrag fällig wird.`, { paymentPlan: "Ein Zeitpunkt fehlt." });
      const step: PaymentPlanStep = { label, percentBp: percent.data, trigger };
      if (trigger === "MILESTONE") {
        const key = (data.planMilestone[i] ?? "").trim();
        if (!key) throw new ActionError(`${row}: Bitte wählen Sie den Meilenstein.`, { paymentPlan: "Ein Meilenstein fehlt." });
        step.milestoneKey = key;
      }
      if (trigger === "DATE") {
        const offset = zInt(0, 730).safeParse(data.planOffset[i] ?? "");
        if (!offset.success || (data.planOffset[i] ?? "").trim() === "") throw new ActionError(`${row}: Bitte geben Sie an, wie viele Tage nach Auftragsstart der Betrag fällig wird.`, { paymentPlan: "Eine Frist fehlt." });
        step.offsetDays = offset.data;
      }
      plan.push(step);
    }

    await updateVersion(
      {
        versionId: version.id,
        expectedVersion: data.version,
        patch: {
          title: data.title,
          contactId: data.contactId ?? null,
          ownerId: data.ownerId ?? null,
          validUntil: data.validUntil,
          desiredStart: data.desiredStart,
          paymentTermDays: data.paymentTermDays,
          intro: data.intro,
          outro: data.outro,
          internalNote: data.internalNote,
          paymentPlan: plan,
        },
      },
      actor(user),
    );
    return { message: "Konditionen gespeichert." };
  },
);

// ── Preisliste ──────────────────────────────────────────────────────────────

export const adoptPricesAction = formAction(z.object({ versionId: zId, version: zVersion, itemIds: zStringList }), async (data) => {
  const { user, version } = await editorOfVersion(data.versionId);
  const agency = await getAgency();
  const result = await adoptPriceList({ versionId: version.id, itemIds: data.itemIds, date: today(agency.timezone), expectedVersion: data.version }, actor(user));
  const changed = result.changes.length;
  const parts = [changed === 0 ? "Kein Preis geändert" : changed === 1 ? "Ein Preis übernommen" : `${changed} Preise übernommen`];
  if (result.kept.length) parts.push(result.kept.length === 1 ? "eine Position bleibt als manuelle Abweichung beim bisherigen Preis" : `${result.kept.length} Positionen bleiben als manuelle Abweichung beim bisherigen Preis`);
  return { message: `${parts.join(", ")}. Der Preisstichtag ist jetzt heute.` };
});

// ── Versand, Fassungen, Entscheidung ────────────────────────────────────────

export const sendQuoteAction = formAction(z.object({ versionId: zId, message: zNullableText(2000) }), async (data) => {
  const { user, version } = await editorOfVersion(data.versionId);
  const sent = await sendQuote({ versionId: version.id, message: data.message }, actor(user));
  // Ohne Zugang kann der Kontakt das Angebot im Portal nicht öffnen: Er erhält dazu eine Einladung.
  let invited = false;
  if (sent.hasEmail) {
    const quote = await db.quote.findUnique({ where: { id: sent.quoteId }, select: { companyId: true, contact: { select: { id: true, archivedAt: true, user: { select: { active: true } } } } } });
    const contact = quote?.contact;
    const pending = contact ? await db.invitation.count({ where: { contactId: contact.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } } }) : 0;
    if (quote && contact && !contact.archivedAt && !contact.user?.active && pending === 0) {
      try {
        await inviteContact({ companyId: quote.companyId, contactId: contact.id }, { userId: user.id, label: user.name });
        invited = true;
      } catch (error) {
        if (!(error instanceof ActionError)) throw error;
      }
    }
  }
  return {
    message: sent.hasEmail
      ? `Angebot ${sent.number} (Version ${sent.versionNo}) versendet.${invited ? " Der Kontakt hatte noch keinen Zugang zum Kundenportal und wurde eingeladen." : ""}`
      : `Angebot ${sent.number} (Version ${sent.versionNo}) ist eingefroren. Der Kontakt hat keine E-Mail-Adresse – es wurde keine Nachricht verschickt.`,
  };
});

export const newVersionAction = formAction(z.object({ quoteId: zId }), async (data) => {
  const user = await actionUser("sales.manage");
  await assertQuoteAccess(user, data.quoteId);
  const draft = await createNewVersion(data.quoteId, actor(user));
  return { redirectTo: `/vertrieb/angebote/${data.quoteId}?version=${draft.versionNo}` };
});

export const discardDraftAction = formAction(z.object({ versionId: zId }), async (data) => {
  const { user, version } = await editorOfVersion(data.versionId);
  const rest = await discardDraftVersion(version.id, actor(user));
  return { redirectTo: `/vertrieb/angebote/${rest.quoteId}?version=${rest.versionNo}` };
});

export const acceptQuoteAction = formAction(
  z.object({
    versionId: zId,
    selected: zStringList,
    name: zText(120, "Bitte nennen Sie, wer das Angebot angenommen hat."),
    method: zText(200, "Bitte halten Sie fest, wie die Annahme belegt ist."),
    note: zNullableText(1000),
    shownGross: z.coerce.number().int(),
    shownMonthly: z.coerce.number().int(),
  }),
  async (data) => {
    const { user, version } = await editorOfVersion(data.versionId);
    await acceptQuote(
      { versionId: version.id, selectedIds: data.selected, name: data.name, note: data.note, method: data.method, shownOneTimeGrossCents: data.shownGross, shownMonthlyNetCents: data.shownMonthly },
      actor(user),
    );
    const order = await db.order.findUnique({ where: { quoteVersionId: version.id }, select: { number: true } });
    return { message: order ? `Annahme dokumentiert. Auftrag ${order.number} ist angelegt.` : "Annahme dokumentiert. Der Auftrag wurde nicht automatisch angelegt – legen Sie ihn über „Auftrag anlegen“ an." };
  },
);

export const declineQuoteAction = formAction(z.object({ versionId: zId, reason: zText(1000, "Bitte halten Sie den Grund fest.") }), async (data) => {
  const { user, version } = await editorOfVersion(data.versionId);
  await declineQuote({ versionId: version.id, reason: data.reason }, actor(user));
  return { message: "Ablehnung dokumentiert." };
});

export const withdrawQuoteAction = formAction(z.object({ quoteId: zId }), async (data) => {
  const user = await actionUser("sales.manage");
  await assertQuoteAccess(user, data.quoteId);
  const out = await db.quoteVersion.count({ where: { quoteId: data.quoteId, status: "SENT" } });
  await withdrawQuote(data.quoteId, actor(user));
  return { message: out > 0 ? "Angebot zurückgezogen. Der Kunde kann es nicht mehr annehmen." : "Angebot zurückgezogen." };
});

/** Legt den Auftrag zu einer angenommenen Fassung an, falls die Regel dazu pausiert war. */
export const createOrderAction = formAction(z.object({ versionId: zId }), async (data) => {
  const { user, version } = await editorOfVersion(data.versionId);
  const { order, created } = await createOrderFromQuote(version.id, actor(user));
  return { message: created ? `Auftrag ${order.number} angelegt.` : `Auftrag ${order.number} besteht bereits.`, redirectTo: `/auftraege/${order.id}` };
});

// ── Rückfragen ──────────────────────────────────────────────────────────────

export const answerQuestionAction = formAction(z.object({ questionId: zId, answer: zText(4000, "Bitte schreiben Sie eine Antwort.") }), async (data) => {
  const user = await actionUser("sales.manage");
  const question = await db.quoteQuestion.findUnique({ where: { id: data.questionId }, select: { id: true, answer: true, quoteVersion: { select: { quoteId: true } } } });
  if (!question) throw new ActionError("Die Rückfrage wurde nicht gefunden.");
  await assertQuoteAccess(user, question.quoteVersion.quoteId);
  if (question.answer) throw new ActionError("Diese Rückfrage ist bereits beantwortet.");
  await answerQuoteQuestion({ questionId: question.id, answer: data.answer }, actor(user));
  return { message: "Antwort gesendet." };
});
