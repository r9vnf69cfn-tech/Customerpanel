import type { Metadata } from "next";
import Link from "next/link";
import { PROOF_KIND } from "@/components/proof/state";
import { Icon } from "@/components/ui/icons";
import { EmptyState } from "@/components/ui/page";
import { formatDay, formatInstant, isoDay, toDay } from "@/lib/dates";
import { DECISION } from "@/lib/labels";
import { param, type RawParams } from "@/lib/params";
import { loadOrderFile } from "../../../data";
import { loadApprovalCenter, loadDesk, type DeskSide } from "../../data";
import { AddVersionDialog } from "../../dialoge";
import { ProofDesk, type DeskDecisionView, type DeskSideView } from "./tisch";

export const metadata: Metadata = { title: "Entwurf prüfen" };

// Solange der Prüftisch offen ist, treten Kopf und Reiter der Auftragsakte zurück: Der Entwurf
// bekommt die Fläche. Ab 1024 px füllt der Tisch das Fenster unter der Kopfleiste und rollt in
// sich; darunter ist er eine gewöhnliche Seite. Die Regeln gelten nur, während er gezeigt wird.
const DESK_CSS = `
#inhalt:has([data-pruefstand]) { max-width: none; padding: 0; }
#inhalt:has([data-pruefstand]) > div > :not(:has([data-pruefstand])) { display: none; }
#inhalt:has([data-pruefstand]) > div > :has([data-pruefstand]) { padding: 0; }
@media (min-width: 1024px) {
  div:has(> #inhalt [data-pruefstand]) { display: flex; flex-direction: column; height: 100dvh; min-height: 0; }
  #inhalt:has([data-pruefstand]) { flex: 1 1 0; min-height: 0; width: 100%; }
  #inhalt:has([data-pruefstand]) > div, #inhalt:has([data-pruefstand]) > div > :has([data-pruefstand]) { height: 100%; }
}
`;

const versionParam = (raw: RawParams, key: string): number | null => {
  const value = Number(param(raw, key));
  return Number.isInteger(value) && value > 0 && value < 10000 ? value : null;
};

function sideView(side: DeskSide): DeskSideView {
  const decisions: DeskDecisionView[] = side.decisions
    .filter((d) => d.requestStatus !== "DRAFT")
    .map((d) => {
      const pending = d.decision === "PENDING" && d.requestStatus === "OPEN";
      const withdrawn = d.decision === "PENDING" && d.requestStatus === "WITHDRAWN";
      const line = withdrawn
        ? "Die Freigabe wurde zurückgezogen, bevor entschieden war."
        : d.decision === "PENDING"
          ? `Vorgelegt am ${formatDay(d.requestedAt ? toDay(d.requestedAt) : null)}${d.dueDate ? ` · Frist ${formatDay(d.dueDate)}` : ""}`
          : `${d.decidedByName ?? "Unbekannt"} · ${formatInstant(d.decidedAt)}`;
      return { itemId: d.itemId, requestId: d.requestId, requestTitle: d.requestTitle, line, pending, label: withdrawn ? "Zurückgezogen" : DECISION[d.decision].label, tone: withdrawn ? "neutral" : DECISION[d.decision].tone, comment: d.comment };
    });
  return {
    version: { id: side.version.id, versionNo: side.version.versionNo, state: side.version.state, uploaded: formatDay(toDay(side.version.uploadedAt)), uploadedBy: side.version.uploadedBy, reviewedBy: side.version.reviewedBy, comments: side.version.comments },
    media: side.media,
    comments: side.comments,
    decisions,
  };
}

export default async function ProofDeskPage({ params, searchParams }: { params: Promise<{ id: string; proofId: string }>; searchParams: Promise<RawParams> }) {
  const { id, proofId } = await params;
  const raw = await searchParams;
  // Prüft Anmeldung und Zugriff auf genau diesen Auftrag (`orderScope`); sonst „nicht gefunden“.
  const { order, perms, today } = await loadOrderFile(id);
  const desk = await loadDesk(order.id, proofId, { version: versionParam(raw, "version"), compare: versionParam(raw, "vergleich") });
  const base = `/auftraege/${order.id}/freigaben`;

  if (!desk.shown) {
    return (
      <div>
        <Link href={base} className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={13} />
          Freigaben
        </Link>
        <EmptyState icon="layers" title={`„${desk.proof.title}“ hat noch keine Version`} action={perms.approvals ? <AddVersionDialog orderId={order.id} proofId={desk.proof.id} proofTitle={desk.proof.title} nextNo={1} origin="tisch" triggerClassName="btn btn-primary" /> : undefined}>
          Laden Sie die erste Version hoch – ein Bild, ein PDF, ein Video oder die Adresse einer Vorschau.
        </EmptyState>
      </div>
    );
  }

  const center = await loadApprovalCenter(order.id);
  const team = [...new Map([...(order.leadUser ? [order.leadUser] : []), ...order.members.filter((m) => m.user.active).map((m) => m.user)].map((u) => [u.id, { id: u.id, name: u.name }])).values()];
  const shown = sideView(desk.shown);
  const subtitle = [PROOF_KIND[shown.media.kind], desk.proof.placement, desk.proof.itemTitle].filter(Boolean).join(" · ");

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: DESK_CSS }} />
      <ProofDesk
        orderId={order.id}
        orderLabel={`${order.number} · ${order.title}`}
        proof={{ id: desk.proof.id, title: desk.proof.title, subtitle, hasItem: !!desk.proof.orderItemId, text: shown.media.kind === "TEXT" }}
        versions={desk.versions.map((v) => ({ id: v.id, versionNo: v.versionNo, state: v.state, uploaded: formatDay(toDay(v.uploadedAt)), uploadedBy: v.uploadedBy, reviewedBy: v.reviewedBy, comments: v.comments }))}
        shown={shown}
        compare={desk.compare ? sideView(desk.compare) : null}
        latestNo={desk.latestNo}
        perms={{ manage: perms.approvals, tasks: perms.tasks }}
        team={team}
        rounds={desk.rounds ? { included: desk.rounds.included, used: desk.rounds.used, exceeded: desk.rounds.exceeded, openNumber: desk.rounds.openRound?.number ?? null } : null}
        approvers={center.approvers}
        milestones={order.milestones.filter((m) => m.status === "PLANNED").map((m) => ({ id: m.id, title: m.title, date: m.plannedDate ? formatDay(m.plannedDate) : null }))}
        minDate={isoDay(today)}
      />
    </>
  );
}
