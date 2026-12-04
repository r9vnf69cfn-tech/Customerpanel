import "server-only";
import { orderScope } from "@/lib/access";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { usedTemplates } from "@/server/order-admin";
import { loadTemplateState } from "@/server/templates";

// Beim Projektabschluss: Aufgaben, die in diesem Auftrag von Hand ergänzt wurden und in der
// Vorlage fehlen. Kam dieselbe Aufgabe schon in anderen Aufträgen derselben Vorlage dazu, ist das
// ein Vorschlag für die Vorlage. Geändert wird die Vorlage nur unter /vorlagen, als Entwurf.

export interface TemplateHint {
  title: string;
  /** Andere Aufträge (soweit sichtbar), in denen dieselbe Aufgabe von Hand ergänzt wurde. */
  others: { id: string; number: string }[];
}

export interface TemplateImprovement {
  templateId: string;
  templateName: string;
  versionNo: number;
  /** Wiederholt ergänzt – Vorschlag für die Vorlage. */
  repeated: TemplateHint[];
  /** Bisher nur in diesem Auftrag ergänzt. */
  single: string[];
  /** Zahl der anderen Aufträge mit dieser Vorlage, die verglichen wurden. */
  compared: number;
  href: string;
}

export interface ClosingHints {
  kind: "abschluss";
  order: { id: string; number: string; title: string; status: string };
  templates: TemplateImprovement[];
  canEditTemplates: boolean;
}

const norm = (title: string) => title.toLowerCase().replace(/\s+/g, " ").trim();
const MANUAL = { sourceType: "MANUAL", status: { not: "CANCELLED" }, contractPeriodId: null } as const;

export async function closingHints(user: SessionUser, orderId: string): Promise<ClosingHints | null> {
  const order = await db.order.findFirst({
    where: { id: orderId, ...orderScope(user) },
    select: {
      id: true,
      number: true,
      title: true,
      status: true,
      items: { select: { id: true, templateVersion: { select: { templateId: true } } } },
      tasks: { where: MANUAL, orderBy: { sortOrder: "asc" }, select: { title: true, orderItemId: true } },
    },
  });
  if (!order) return null;
  const used = await usedTemplates(db, order.id);
  const templateIds = new Set(order.items.map((i) => i.templateVersion?.templateId).filter((id): id is string => !!id));
  const templates: TemplateImprovement[] = [];
  for (const t of used) {
    const state = await loadTemplateState(t.templateId);
    if (!state) continue;
    const known = new Set(state.working.tasks.map((task) => norm(task.title)));
    const mine = new Set(order.items.filter((i) => i.templateVersion?.templateId === t.templateId).map((i) => i.id));
    const added = new Map<string, string>();
    for (const task of order.tasks) {
      const belongs = task.orderItemId ? mine.has(task.orderItemId) : templateIds.size === 1;
      const id = norm(task.title);
      if (belongs && id && !known.has(id) && !added.has(id)) added.set(id, task.title.trim());
    }
    // Vergleich nur mit Aufträgen, die die Person selbst sehen darf.
    const others = await db.order.findMany({
      where: { AND: [{ id: { not: order.id } }, { items: { some: { templateVersion: { is: { templateId: t.templateId } } } } }, orderScope(user)] },
      orderBy: { number: "asc" },
      take: 200,
      select: { id: true, number: true, items: { select: { id: true, templateVersion: { select: { templateId: true } } } }, tasks: { where: MANUAL, select: { title: true, orderItemId: true } } },
    });
    const seen = new Map<string, Map<string, { id: string; number: string }>>();
    for (const other of others) {
      const theirs = new Set(other.items.filter((i) => i.templateVersion?.templateId === t.templateId).map((i) => i.id));
      const only = new Set(other.items.map((i) => i.templateVersion?.templateId).filter(Boolean)).size === 1;
      for (const task of other.tasks) {
        const id = norm(task.title);
        if (!added.has(id) || !(task.orderItemId ? theirs.has(task.orderItemId) : only)) continue;
        const list = seen.get(id) ?? new Map();
        list.set(other.id, { id: other.id, number: other.number });
        seen.set(id, list);
      }
    }
    const repeated: TemplateHint[] = [];
    const single: string[] = [];
    for (const [id, title] of added) {
      const hits = seen.get(id);
      if (hits?.size) repeated.push({ title, others: [...hits.values()] });
      else single.push(title);
    }
    repeated.sort((a, b) => b.others.length - a.others.length || a.title.localeCompare(b.title, "de"));
    templates.push({ templateId: t.templateId, templateName: t.templateName, versionNo: t.versionNo, repeated, single, compared: others.length, href: `/vorlagen/${t.templateId}/vorschlaege` });
  }
  return { kind: "abschluss", order: { id: order.id, number: order.number, title: order.title, status: order.status }, templates, canEditTemplates: hasPermission(user, "templates.manage") };
}
