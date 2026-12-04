import "server-only";
import type { Db } from "@/lib/db";

// Blockierungen.
//
// Eine Blockierung verbindet etwas, das wartet (Aufgabe, Meilenstein, Leistung), mit dem
// konkreten Grund (Material, Zugang, Rückfrage, Freigabe, Briefing). Sie wird nie von Hand
// „erledigt“: Sie löst sich, sobald der Grund entfällt – und nur dann.

export interface BlockerState {
  resolved: boolean;
  /** Menschlich lesbarer Grund, z. B. „Logo fehlt“. */
  reason: string;
}

export function materialResolved(status: string): boolean {
  return status === "CHECKED" || status === "NOT_AVAILABLE";
}

/**
 * Bewertet alle Blockierungen eines Auftrags neu. Gibt zurück, wie viele sich gelöst haben
 * und wie viele wieder aufgegangen sind (z. B. weil Material als ungeeignet zurückging).
 */
export async function reevaluateBlockers(client: Db, orderId: string): Promise<{ resolved: number; reopened: number }> {
  const blockers = await client.blocker.findMany({
    where: { orderId },
    include: {
      materialRequest: { select: { status: true } },
      accessGrant: { select: { status: true } },
      query: { select: { status: true } },
      approvalRequest: { select: { status: true, items: { select: { decision: true, proofVersion: { select: { proof: { select: { status: true } } } } } } } },
      briefing: { select: { status: true } },
    },
  });
  let resolved = 0;
  let reopened = 0;
  for (const b of blockers) {
    let done = false;
    if (b.materialRequest) done = materialResolved(b.materialRequest.status);
    else if (b.accessGrant) done = b.accessGrant.status === "ACTIVE";
    else if (b.query) done = b.query.status !== "OPEN";
    // Eine Freigabe hält nichts mehr auf, wenn jedes ihrer Ergebnisse freigegeben ist – in der
    // vorgelegten Version oder, nach einem Änderungswunsch, in einer späteren.
    else if (b.approvalRequest) done = b.approvalRequest.status !== "OPEN" && b.approvalRequest.items.every((i) => i.decision === "APPROVED" || i.proofVersion.proof.status === "APPROVED");
    else if (b.briefing) done = b.briefing.status === "SUBMITTED" || b.briefing.status === "REVIEWED";
    else done = false; // Grund wurde gelöscht (Kaskade) – kommt praktisch nicht vor
    if (done && !b.resolvedAt) {
      await client.blocker.update({ where: { id: b.id }, data: { resolvedAt: new Date() } });
      resolved++;
    } else if (!done && b.resolvedAt) {
      await client.blocker.update({ where: { id: b.id }, data: { resolvedAt: null } });
      reopened++;
    }
  }
  return { resolved, reopened };
}

export interface OpenBlocker {
  id: string;
  orderId: string;
  kind: "MATERIAL" | "ACCESS" | "QUERY" | "APPROVAL" | "BRIEFING";
  reason: string;
  /** Bezeichnung der Ursache ohne Zustand, z. B. „Logo“ oder der Titel der Freigabe. */
  subject: string;
  /** Zustand der Ursache, z. B. der Zustand der Materialanforderung. */
  causeStatus: string;
  since: Date;
  /** Wer ist am Zug: der Kunde oder die Agentur? */
  waitingOn: "CLIENT" | "AGENCY";
  /** Wen betrifft es? */
  taskId: string | null;
  taskTitle: string | null;
  milestoneId: string | null;
  milestoneTitle: string | null;
  milestoneDate: Date | null;
  orderItemId: string | null;
  /** Wohin führt die direkte Aktion? */
  targetId: string;
  href: string;
}

const ACCESS_LABEL: Record<string, string> = {
  GOOGLE_ADS: "Google-Ads-Konto",
  META_BUSINESS: "Meta Business Manager",
  GA4: "Google Analytics",
  TAG_MANAGER: "Tag Manager",
  SEARCH_CONSOLE: "Search Console",
  DOMAIN: "Domain",
  HOSTING: "Hosting",
  CMS: "Redaktionssystem",
  OTHER: "Zugang",
};

/** Offene Blockierungen mit Grund, Dauer und Sprungziel – Grundlage für Heute, Auftragsakte und Startfähigkeit. */
export async function openBlockers(client: Db, where: { orderId?: string; orderIds?: string[] }): Promise<OpenBlocker[]> {
  const rows = await client.blocker.findMany({
    where: { resolvedAt: null, ...(where.orderId ? { orderId: where.orderId } : {}), ...(where.orderIds ? { orderId: { in: where.orderIds } } : {}) },
    include: {
      task: { select: { id: true, title: true, status: true, milestone: { select: { id: true, title: true, plannedDate: true } } } },
      milestone: { select: { id: true, title: true, plannedDate: true, status: true } },
      materialRequest: { select: { id: true, title: true, status: true, requestedAt: true, receivedAt: true, checkedAt: true } },
      accessGrant: { select: { id: true, kind: true, label: true, status: true, requestedAt: true, createdAt: true } },
      query: { select: { id: true, subject: true, createdAt: true, toContactId: true } },
      approvalRequest: { select: { id: true, title: true, status: true, requestedAt: true, completedAt: true, createdAt: true, items: { select: { decision: true, proofVersion: { select: { proof: { select: { status: true } } } } } } } },
      briefing: { select: { id: true, title: true, status: true, sentAt: true, createdAt: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  const out: OpenBlocker[] = [];
  for (const b of rows) {
    if (b.task && (b.task.status === "DONE" || b.task.status === "CANCELLED")) continue;
    if (b.milestone && b.milestone.status !== "PLANNED") continue;
    const base = {
      id: b.id,
      orderId: b.orderId,
      taskId: b.task?.id ?? null,
      taskTitle: b.task?.title ?? null,
      milestoneId: b.milestone?.id ?? b.task?.milestone?.id ?? null,
      milestoneTitle: b.milestone?.title ?? b.task?.milestone?.title ?? null,
      milestoneDate: b.milestone?.plannedDate ?? b.task?.milestone?.plannedDate ?? null,
      orderItemId: b.orderItemId,
    };
    if (b.materialRequest) {
      const m = b.materialRequest;
      const reason = m.status === "RECEIVED" ? `${m.title} ist eingegangen und noch nicht geprüft` : m.status === "UNSUITABLE" || m.status === "REPLACEMENT_REQUESTED" ? `${m.title} ist ungeeignet – Ersatz angefordert` : `${m.title} fehlt`;
      // Gewartet wird, seit der jetzige Zustand gilt: seit dem Eingang (wir prüfen) oder seit der Bitte um Ersatz.
      const since = m.status === "RECEIVED" ? (m.receivedAt ?? m.requestedAt) : m.status === "UNSUITABLE" || m.status === "REPLACEMENT_REQUESTED" ? (m.checkedAt ?? m.requestedAt) : m.requestedAt;
      out.push({ ...base, kind: "MATERIAL", reason, subject: m.title, causeStatus: m.status, since, waitingOn: m.status === "RECEIVED" ? "AGENCY" : "CLIENT", targetId: m.id, href: `/auftraege/${b.orderId}/material#material-${m.id}` });
    } else if (b.accessGrant) {
      const a = b.accessGrant;
      const label = a.label || ACCESS_LABEL[a.kind] || "Zugang";
      const name = /^zugang/i.test(label) ? label : `Zugang „${label}“`;
      out.push({ ...base, kind: "ACCESS", subject: label, causeStatus: a.status, reason: a.status === "PROBLEM" ? `${name} funktioniert nicht` : a.status === "INVITED" ? `Einladung zu „${label}“ ist noch nicht angenommen und geprüft` : a.status === "NOT_REQUESTED" ? `${name} ist noch nicht angefragt` : `${name} fehlt`, since: a.requestedAt ?? a.createdAt, waitingOn: a.status === "NOT_REQUESTED" || a.status === "INVITED" ? "AGENCY" : "CLIENT", targetId: a.id, href: `/auftraege/${b.orderId}/material#zugang-${a.id}` });
    } else if (b.query) {
      out.push({ ...base, kind: "QUERY", subject: b.query.subject, causeStatus: "OPEN", reason: `Rückfrage offen: ${b.query.subject}`, since: b.query.createdAt, waitingOn: b.query.toContactId ? "CLIENT" : "AGENCY", targetId: b.query.id, href: `/auftraege/${b.orderId}/material#rueckfrage-${b.query.id}` });
    } else if (b.approvalRequest) {
      const r = b.approvalRequest;
      if (r.status === "OPEN") {
        out.push({ ...base, kind: "APPROVAL", subject: r.title, causeStatus: r.status, reason: `Freigabe offen: ${r.title}`, since: r.requestedAt ?? r.createdAt, waitingOn: "CLIENT", targetId: r.id, href: `/auftraege/${b.orderId}/freigaben/${r.id}` });
      } else {
        // Der Kunde hat entschieden und Änderungen gewünscht. Liegt die neue Version schon wieder
        // zur Freigabe vor, trägt die neue Freigabe die Blockierung – sonst ist die Agentur am Zug.
        const reworking = r.items.some((i) => i.decision === "CHANGES_REQUESTED" && i.proofVersion.proof.status !== "APPROVED" && i.proofVersion.proof.status !== "IN_REVIEW");
        if (reworking) out.push({ ...base, kind: "APPROVAL", subject: r.title, causeStatus: "CHANGES_REQUESTED", reason: `Änderungswunsch noch nicht umgesetzt: ${r.title}`, since: r.completedAt ?? r.requestedAt ?? r.createdAt, waitingOn: "AGENCY", targetId: r.id, href: `/auftraege/${b.orderId}/freigaben/${r.id}` });
      }
    } else if (b.briefing) {
      out.push({ ...base, kind: "BRIEFING", subject: b.briefing.title, causeStatus: b.briefing.status, reason: b.briefing.status === "DRAFT" ? "Briefing ist noch nicht versendet" : "Briefing ist noch nicht abgesendet", since: b.briefing.sentAt ?? b.briefing.createdAt, waitingOn: b.briefing.status === "DRAFT" ? "AGENCY" : "CLIENT", targetId: b.briefing.id, href: `/auftraege/${b.orderId}/material#briefing` });
    }
  }
  return out;
}

export interface ItemReadiness {
  orderItemId: string;
  title: string;
  /** Kann die Arbeit an dieser Leistung beginnen? */
  ready: boolean;
  /** Was fehlt konkret – nur Gründe, von denen diese Leistung abhängt. */
  missing: { reason: string; href: string; since: Date }[];
  /** Aufgaben dieser Leistung, die trotz fehlender Punkte begonnen werden können. */
  unblockedTasks: number;
  blockedTasks: number;
}

/** Startfähigkeit je Leistung: Ein fehlender Werbekonto-Zugang blockiert nur die davon abhängigen Arbeiten. */
export async function startReadiness(client: Db, orderId: string): Promise<ItemReadiness[]> {
  const [items, blockers, tasks] = await Promise.all([
    client.orderItem.findMany({ where: { orderId, costKind: "FEE", status: { not: "CANCELLED" } }, orderBy: { sortOrder: "asc" }, select: { id: true, title: true } }),
    openBlockers(client, { orderId }),
    client.task.findMany({ where: { orderId, status: { in: ["TODO", "DOING", "REVIEW"] } }, select: { id: true, orderItemId: true } }),
  ]);
  return items.map((item) => {
    const itemTasks = tasks.filter((t) => t.orderItemId === item.id);
    const itemTaskIds = new Set(itemTasks.map((t) => t.id));
    const relevant = blockers.filter((b) => b.orderItemId === item.id || (b.taskId && itemTaskIds.has(b.taskId)));
    const blockedTaskIds = new Set(relevant.map((b) => b.taskId).filter(Boolean));
    const seen = new Set<string>();
    const missing = relevant
      .filter((b) => (seen.has(b.targetId) ? false : (seen.add(b.targetId), true)))
      .map((b) => ({ reason: b.reason, href: b.href, since: b.since }));
    return { orderItemId: item.id, title: item.title, ready: missing.length === 0, missing, unblockedTasks: itemTasks.length - blockedTaskIds.size, blockedTasks: blockedTaskIds.size };
  });
}
