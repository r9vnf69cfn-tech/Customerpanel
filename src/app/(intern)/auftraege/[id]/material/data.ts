import "server-only";
import { cache } from "react";
import { today, zonedInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { getAgency } from "@/lib/settings";
import { startReadiness } from "@/server/blockers";
import { briefingProgress, briefingSections, isVisible } from "@/server/onboarding";
import { loadOrderBlockers } from "../data";

// Daten des Reiters „Material“. Der Zugriff auf den Auftrag ist vorher über `loadOrderFile`
// geprüft; jede Abfrage hier ist auf genau diesen Auftrag begrenzt.

/** Was eine offene Ursache aufhält: Aufgaben und Meilensteine, zusammengefasst je Ursache. */
function heldBy(blockers: Awaited<ReturnType<typeof loadOrderBlockers>>) {
  const map = new Map<string, string[]>();
  for (const b of blockers) {
    const key = `${b.kind}:${b.targetId}`;
    const list = map.get(key) ?? [];
    const label = b.taskTitle ?? (b.milestoneTitle ? `Meilenstein „${b.milestoneTitle}“` : null);
    if (label && !list.includes(label)) list.push(label);
    map.set(key, list);
  }
  return map;
}

export const loadMaterialPage = cache(async (orderId: string, companyId: string) => {
  const dayStart = zonedInstant(today(), "00:00");
  const [materials, grants, briefings, queries, readiness, blockers, tasks, agency, remindedToday] = await Promise.all([
    db.materialRequest.findMany({
      where: { orderId },
      orderBy: [{ sortOrder: "asc" }, { requestedAt: "asc" }],
      include: {
        files: { where: { deletedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true, originalName: true, mimeType: true, sizeBytes: true, createdAt: true, uploaderLabel: true, uploadedByContactId: true } },
        milestone: { select: { id: true, title: true, plannedDate: true } },
        orderItem: { select: { id: true, title: true } },
      },
    }),
    db.accessGrant.findMany({ where: { orderId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], include: { orderItem: { select: { id: true, title: true } } } }),
    db.briefing.findMany({ where: { orderId }, orderBy: { createdAt: "asc" }, include: { answers: true } }),
    db.query.findMany({ where: { orderId }, orderBy: { createdAt: "desc" } }),
    startReadiness(db, orderId),
    loadOrderBlockers(orderId),
    db.task.findMany({ where: { orderId, status: { in: ["TODO", "DOING", "REVIEW"] } }, orderBy: [{ dueDate: "asc" }, { sortOrder: "asc" }], select: { id: true, title: true }, take: 60 }),
    getAgency(),
    db.outboxMessage.findFirst({ where: { templateKey: "material.reminder", orderId, createdAt: { gte: dayStart } }, select: { id: true } }),
  ]);

  // Namen zu den gespeicherten Kennungen: interne Personen und Kontakte dieses Kunden.
  const userIds = new Set<string>();
  const contactIds = new Set<string>();
  for (const m of materials) {
    if (m.checkedById) userIds.add(m.checkedById);
    if (m.responsibleContactId) contactIds.add(m.responsibleContactId);
  }
  for (const g of grants) {
    if (g.lastCheckedById) userIds.add(g.lastCheckedById);
    if (g.responsibleContactId) contactIds.add(g.responsibleContactId);
  }
  for (const b of briefings) {
    if (b.reviewedById) userIds.add(b.reviewedById);
    if (b.submittedByContactId) contactIds.add(b.submittedByContactId);
  }
  for (const q of queries) {
    if (q.fromUserId) userIds.add(q.fromUserId);
    if (q.toUserId) userIds.add(q.toUserId);
    if (q.fromContactId) contactIds.add(q.fromContactId);
    if (q.toContactId) contactIds.add(q.toContactId);
  }
  const taskIds = [...new Set(queries.map((q) => q.taskId).filter((id): id is string => !!id))];
  const fileIds = new Set<string>();
  const briefingViews = briefings.map((briefing) => {
    const sections = briefingSections(briefing.definition);
    const values = new Map(briefing.answers.map((a) => [a.questionKey, a.value]));
    const answers = new Map(briefing.answers.map((a) => [a.questionKey, a]));
    const visible = sections
      .map((section) => ({ ...section, questions: section.questions.filter((q) => isVisible(q, values)) }))
      .filter((section) => section.questions.length > 0);
    for (const question of visible.flatMap((s) => s.questions)) {
      if (question.type !== "file") continue;
      const value = values.get(question.key);
      for (const id of Array.isArray(value) ? value : value ? [value] : []) if (typeof id === "string") fileIds.add(id);
    }
    return { briefing, sections: visible, answers, progress: briefingProgress(sections, briefing.answers) };
  });

  const [users, contacts, queryTasks, briefingFiles] = await Promise.all([
    userIds.size ? db.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, name: true } }) : [],
    contactIds.size ? db.contact.findMany({ where: { id: { in: [...contactIds] }, companyId }, select: { id: true, firstName: true, lastName: true } }) : [],
    taskIds.length ? db.task.findMany({ where: { id: { in: taskIds }, orderId }, select: { id: true, title: true } }) : [],
    fileIds.size ? db.fileAsset.findMany({ where: { id: { in: [...fileIds] }, orderId, deletedAt: null }, select: { id: true, originalName: true, mimeType: true, sizeBytes: true } }) : [],
  ]);

  return {
    materials,
    grants,
    briefings: briefingViews,
    queries,
    readiness,
    blockers,
    held: heldBy(blockers),
    tasks,
    agency: { name: agency.name, email: agency.email ?? null, testMode: agency.testMode },
    remindedToday: !!remindedToday,
    userName: new Map(users.map((u) => [u.id, u.name])),
    contactName: new Map(contacts.map((c) => [c.id, `${c.firstName} ${c.lastName}`])),
    taskTitle: new Map(queryTasks.map((t) => [t.id, t.title])),
    briefingFile: new Map(briefingFiles.map((f) => [f.id, f])),
  };
});

export type MaterialPageData = Awaited<ReturnType<typeof loadMaterialPage>>;
