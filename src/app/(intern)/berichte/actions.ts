"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { today } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { actionUser, type SessionUser } from "@/lib/session";
import { zDay, zId, zOptionalDay, zOptionalText, zText, zVersion } from "@/lib/validation";
import { discardClientUpdate, prepareClientUpdate, publishClientUpdate, saveClientUpdate } from "@/server/client-updates";
import { addTimelineEvent, createReport, discardReport, EVENT_KINDS, prefillReport, publishReport, removeTimelineEvent, reportScope, saveReport } from "@/server/reports";

const actorOf = (user: SessionUser) => ({ userId: user.id, label: user.name });

/** Bericht nur, wenn der Benutzer Kunde und Auftrag sehen darf – eine ID allein öffnet nichts. */
async function ownReport(user: SessionUser, reportId: string) {
  const report = await db.report.findFirst({ where: { id: reportId, ...reportScope(user) }, select: { id: true, companyId: true, orderId: true, status: true } });
  if (!report) throw new ActionError("Dieser Bericht ist nicht vorhanden oder für Sie nicht freigeschaltet.");
  return report;
}

export const createReportAction = formAction(z.object({ orderId: zId, periodStart: zDay, periodEnd: zDay, title: zOptionalText(200) }), async (data) => {
  const user = await actionUser("reports.clients");
  await assertOrderAccess(user, data.orderId);
  const report = await createReport({ orderId: data.orderId, title: data.title ?? null, periodStart: data.periodStart, periodEnd: data.periodEnd }, actorOf(user));
  return { message: "Bericht als Entwurf angelegt.", redirectTo: `/berichte/${report.id}` };
});

const zSection = z.string().max(20000, "Höchstens 20.000 Zeichen.").default("");

export const saveReportAction = formAction(
  z.object({ reportId: zId, version: zVersion, title: zText(200, "Bitte einen Titel angeben."), goal: zSection, workDone: zSection, insights: zSection, nextSteps: zSection, decisions: zSection }),
  async (data) => {
    const user = await actionUser("reports.clients");
    const report = await ownReport(user, data.reportId);
    await saveReport({ reportId: report.id, title: data.title, texts: { goal: data.goal, workDone: data.workDone, insights: data.insights, nextSteps: data.nextSteps, decisions: data.decisions }, expectedVersion: data.version }, actorOf(user));
    return { message: "Entwurf gespeichert." };
  },
);

export const prefillReportAction = formAction(z.object({ reportId: zId }), async (data) => {
  const user = await actionUser("reports.clients");
  const report = await ownReport(user, data.reportId);
  const { filled } = await prefillReport(report.id, actorOf(user));
  return { message: filled.length ? `Aus den Projektdaten gefüllt: ${filled.join(", ")}.` : "Nichts zu füllen: Die Abschnitte sind bereits beschrieben oder es gibt im Zeitraum keine Projektdaten." };
});

/** Veröffentlichen ist eine bewusste Handlung mit eigenem Recht. */
export const publishReportAction = formAction(z.object({ reportId: zId, version: zVersion, confirm: z.literal("on", { error: "Bitte bestätigen Sie die Veröffentlichung." }) }), async (data) => {
  const user = await actionUser("reports.clients");
  if (!hasPermission(user, "portal.publish")) throw new ActionError("Berichte veröffentlicht die Projektleitung. Ihnen fehlt das Recht „Im Kundenportal veröffentlichen“.");
  const report = await ownReport(user, data.reportId);
  const result = await publishReport({ reportId: report.id, expectedVersion: data.version }, actorOf(user));
  return { message: result.fresh ? "Bericht veröffentlicht. Der Stand ist festgehalten, der Kunde sieht ihn im Portal und erhält einen Hinweis per E-Mail." : "Der Bericht war bereits veröffentlicht." };
});

export const discardReportAction = formAction(z.object({ reportId: zId }), async (data) => {
  const user = await actionUser("reports.clients");
  const report = await ownReport(user, data.reportId);
  await discardReport(report.id, actorOf(user));
  return { message: "Entwurf verworfen.", redirectTo: "/berichte" };
});

export const addEventAction = formAction(z.object({ reportId: zId, date: zDay, kind: z.enum(EVENT_KINDS), title: zText(160, "Bitte das Ereignis benennen."), note: zOptionalText(500) }), async (data) => {
  const user = await actionUser("reports.clients");
  const report = await ownReport(user, data.reportId);
  await addTimelineEvent({ companyId: report.companyId, orderId: report.orderId, date: data.date, kind: data.kind, title: data.title, note: data.note ?? null }, actorOf(user));
  return { message: "Ereignis eingetragen." };
});

export const removeEventAction = formAction(z.object({ reportId: zId, eventId: zId }), async (data) => {
  const user = await actionUser("reports.clients");
  const report = await ownReport(user, data.reportId);
  // Das Ereignis muss zum Kunden dieses Berichts gehören.
  const event = await db.timelineEvent.findFirst({ where: { id: data.eventId, companyId: report.companyId }, select: { id: true } });
  if (!event) throw new ActionError("Das Ereignis wurde nicht gefunden.");
  await removeTimelineEvent(event.id, actorOf(user));
  return { message: "Ereignis entfernt." };
});

// ── Wochen- und Monatsupdates ───────────────────────────────────────────────

async function ownUpdate(user: SessionUser, updateId: string) {
  const update = await db.clientUpdate.findUnique({ where: { id: updateId }, select: { id: true, orderId: true } });
  if (!update) throw new ActionError("Das Update wurde nicht gefunden.");
  await assertOrderAccess(user, update.orderId);
  return update;
}

export const prepareUpdateAction = formAction(z.object({ orderId: zId, kind: z.enum(["WEEKLY", "MONTHLY"]), reference: zOptionalDay }), async (data) => {
  const user = await actionUser("reports.clients");
  await assertOrderAccess(user, data.orderId);
  const now = today();
  const { update, created } = await prepareClientUpdate({ orderId: data.orderId, kind: data.kind, reference: data.reference ?? now, today: now }, actorOf(user));
  return { message: created ? "Update aus den Projektdaten vorbereitet." : "Für diesen Zeitraum gibt es bereits einen Entwurf.", redirectTo: `/berichte/updates/${update.id}` };
});

export const saveUpdateAction = formAction(z.object({ updateId: zId, title: zText(200, "Bitte einen Titel angeben."), body: zText(10000, "Bitte einen Text angeben.") }), async (data) => {
  const user = await actionUser("reports.clients");
  const update = await ownUpdate(user, data.updateId);
  await saveClientUpdate(update.id, { title: data.title, body: data.body }, actorOf(user));
  return { message: "Entwurf gespeichert." };
});

export const publishUpdateAction = formAction(z.object({ updateId: zId, confirm: z.literal("on", { error: "Bitte bestätigen Sie die Veröffentlichung." }) }), async (data) => {
  const user = await actionUser("reports.clients");
  if (!hasPermission(user, "portal.publish")) throw new ActionError("Updates veröffentlicht die Projektleitung. Ihnen fehlt das Recht „Im Kundenportal veröffentlichen“.");
  const update = await ownUpdate(user, data.updateId);
  await publishClientUpdate(update.id, actorOf(user));
  return { message: "Update veröffentlicht. Der Kunde sieht es im Portal und erhält einen Hinweis per E-Mail." };
});

export const discardUpdateAction = formAction(z.object({ updateId: zId }), async (data) => {
  const user = await actionUser("reports.clients");
  const update = await ownUpdate(user, data.updateId);
  await discardClientUpdate(update.id, actorOf(user));
  return { message: "Entwurf verworfen.", redirectTo: "/berichte/updates" };
});
