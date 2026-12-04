import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Money, Section, State } from "@/components/ui/page";
import { Person } from "@/components/ui/person";
import { ActivityFeed } from "@/components/ui/timeline";
import { WaitingList } from "@/components/ui/waiting";
import { redactEntries } from "@/lib/activity-view";
import { daysBetween, formatDay, formatDayWeekday, relativeDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { BILLING_MODE, DOMAIN, ORDER_ITEM_STATUS } from "@/lib/labels";
import { formatMoney, formatQuantity } from "@/lib/money";
import { ROLE_LABELS } from "@/lib/permissions";
import { orderFinance } from "@/server/billing";
import { startReadiness } from "@/server/blockers";
import { addNoteAction } from "./actions";
import { loadOrderBlockers, loadOrderFile } from "./data";

const PRESENTED = ["AWAITING_APPROVAL", "CHANGES_REQUESTED", "APPROVED", "DELIVERED"];
const APPROVED = ["APPROVED", "DELIVERED"];

export default async function OrderOverviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user, order, perms, today } = await loadOrderFile(id);
  const base = `/auftraege/${order.id}`;
  const [blockers, deliverables, readiness, activities, finance, contactNames] = await Promise.all([
    loadOrderBlockers(id),
    db.deliverable.findMany({ where: { orderId: id }, select: { id: true, status: true, orderItemId: true } }),
    startReadiness(db, id),
    db.activity.findMany({ where: { orderId: id }, orderBy: { occurredAt: "desc" }, take: 6 }),
    perms.finance ? orderFinance(db, id, new Date()) : null,
    db.materialRequest.findMany({ where: { orderId: id, responsibleContactId: { not: null } }, select: { id: true, responsibleContactId: true } }),
  ]);

  const items = order.items.filter((i) => i.status !== "CANCELLED");
  const feeItems = items.filter((i) => i.costKind !== "MEDIA_BUDGET");
  const media = items.filter((i) => i.costKind === "MEDIA_BUDGET");
  const presented = deliverables.filter((d) => PRESENTED.includes(d.status)).length;
  const approved = deliverables.filter((d) => APPROVED.includes(d.status)).length;
  const readyOf = new Map(readiness.map((r) => [r.orderItemId, r]));
  const nextMilestoneOf = (itemId: string) => order.milestones.find((m) => m.orderItemId === itemId && m.status === "PLANNED") ?? null;
  const contactOf = new Map(order.contacts.map((c) => [c.contactId, `${c.contact.firstName} ${c.contact.lastName}`]));
  const responsibleOf = new Map(contactNames.map((m) => [m.id, contactOf.get(m.responsibleContactId!) ?? null]));

  const waiting = blockers.map((b) => ({ ...b, contact: b.kind === "MATERIAL" ? (responsibleOf.get(b.targetId) ?? null) : null }));
  const blockedMilestones = new Map<string, string[]>();
  for (const b of blockers) {
    if (!b.milestoneId) continue;
    const list = blockedMilestones.get(b.milestoneId) ?? [];
    if (!list.includes(b.reason)) list.push(b.reason);
    blockedMilestones.set(b.milestoneId, list);
  }

  // Fünf getrennte Stände: vereinbart → geliefert → freigegeben → abrechenbar → bezahlt.
  const ledger: { label: string; value: string; note: string; tone?: "warn" | "bad" }[] = [];
  if (finance) {
    const oneTime = finance.originalFeeCents + finance.changeFeeCents + finance.thirdPartyCents;
    const notes = [oneTime > 0 && finance.monthlyFeeCents > 0 ? `einmalig, dazu ${formatMoney(finance.monthlyFeeCents)} monatlich` : oneTime > 0 ? "einmalig netto" : "netto je Monat", finance.changeFeeCents > 0 ? `davon ${formatMoney(finance.changeFeeCents)} aus Nachträgen` : null].filter(Boolean);
    ledger.push({ label: "Vereinbart", value: formatMoney(oneTime > 0 ? oneTime : finance.monthlyFeeCents), note: notes.join(" · ") });
  } else {
    ledger.push({ label: "Vereinbart", value: plural(feeItems.length, "Leistung", "Leistungen"), note: plural(deliverables.length, "Ergebnis", "Ergebnisse") });
  }
  ledger.push({ label: "Geliefert", value: deliverables.length ? `${presented} von ${deliverables.length}` : "–", note: deliverables.length ? "Ergebnisse dem Kunden vorgelegt" : "keine einzelnen Ergebnisse vereinbart" });
  ledger.push({ label: "Freigegeben", value: deliverables.length ? `${approved} von ${deliverables.length}` : "–", note: presented - approved > 0 ? `${presented - approved} ${presented - approved === 1 ? "wartet" : "warten"} auf Entscheidung oder Korrektur` : "vom Kunden freigegeben", tone: presented - approved > 0 ? "warn" : undefined });
  if (finance) {
    ledger.push({ label: "Abrechenbar", value: formatMoney(finance.readyCents), note: `berechnet ${formatMoney(finance.invoicedNetCents)} · geplant ${formatMoney(finance.plannedCents)}`, tone: finance.readyCents > 0 ? "warn" : undefined });
    ledger.push({ label: "Bezahlt", value: formatMoney(finance.paidCents), note: finance.overdueCents > 0 ? `${formatMoney(finance.overdueCents)} überfällig` : finance.openCents > 0 ? `${formatMoney(finance.openCents)} offen` : "nichts offen", tone: finance.overdueCents > 0 ? "bad" : undefined });
  }

  return (
    <div className="grid gap-x-10 gap-y-10 xl:grid-cols-[minmax(0,1fr)_21rem]">
      <div className="min-w-0 space-y-10">
        <section aria-label="Stand des Auftrags">
          <dl className={`grid grid-cols-2 gap-px border-y border-line-strong bg-line sm:grid-cols-3 ${finance ? "lg:grid-cols-5" : ""}`}>
            {ledger.map((entry, index) => (
              <div key={entry.label} className="min-w-0 bg-paper px-3 py-3 last:col-span-2 sm:last:col-span-1 lg:first:pl-0">
                <dt className="label flex items-center gap-1.5">
                  <span className="num text-ink-faint">{index + 1}</span> {entry.label}
                </dt>
                <dd className="num mt-1 text-lg font-semibold text-ink">{entry.value}</dd>
                <dd className={`mt-0.5 text-xs ${entry.tone === "bad" ? "font-medium text-red" : entry.tone === "warn" ? "text-amber" : "text-ink-mute"}`}>{entry.note}</dd>
              </div>
            ))}
          </dl>
          {media.length > 0 && (
            <p className="mt-2 text-xs text-ink-mute">
              Werbebudget {media.map((m) => `${formatMoney(m.netCents)} ${BILLING_MODE[m.billing]}${m.mediaPayer === "VIA_AGENCY" ? " über die Agentur" : " direkt an die Plattform"}`).join(", ")} – kein Agenturhonorar und in keiner dieser Zahlen enthalten.
            </p>
          )}
        </section>

        <Section title="Was der Kunde gekauft hat" actions={<Link href={`${base}/umfang`} className="link text-sm">Umfang im Einzelnen</Link>}>
          <div className="scrollbar-thin -mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
            <table className="tbl min-w-[36rem]">
              <thead>
                <tr>
                  <th>Leistung</th>
                  <th>Stand</th>
                  <th>Nächster Meilenstein</th>
                  {perms.finance && <th className="r">Honorar netto</th>}
                </tr>
              </thead>
              <tbody>
                {feeItems.map((item) => {
                  const ready = readyOf.get(item.id);
                  const milestone = nextMilestoneOf(item.id);
                  const status = ORDER_ITEM_STATUS[item.status];
                  return (
                    <tr key={item.id}>
                      <td className="max-w-[22rem]">
                        <p className="font-medium text-ink [overflow-wrap:anywhere]">
                          {item.quantityMilli !== 1000 && <span className="num">{formatQuantity(item.quantityMilli)} × </span>}
                          {item.title}
                        </p>
                        <p className="text-xs text-ink-mute">
                          {DOMAIN[item.domain]} · {BILLING_MODE[item.billing]}
                          {item.sourceChangeRequestId ? " · aus Nachtrag" : ""}
                          {item.billing === "ONE_TIME" && item.includedRevisions > 0 ? ` · ${plural(item.includedRevisions, "Korrekturrunde", "Korrekturrunden")}` : ""}
                        </p>
                      </td>
                      <td>
                        <State tone={status.tone}>{status.label}</State>
                        {ready && !ready.ready && item.status !== "ACCEPTED" && (
                          <p className="mt-0.5 text-xs text-amber">
                            {ready.unblockedTasks > 0 ? `${plural(ready.blockedTasks, "Aufgabe wartet", "Aufgaben warten")}, ${ready.unblockedTasks} können beginnen` : `wartet: ${ready.missing[0].reason}`}
                          </p>
                        )}
                      </td>
                      <td>
                        {milestone ? (
                          <>
                            <span className="[overflow-wrap:anywhere]">{milestone.title}</span>
                            <span className={`num block text-xs ${milestone.plannedDate && milestone.plannedDate < today ? "font-medium text-red" : "text-ink-mute"}`}>
                              {formatDayWeekday(milestone.plannedDate)} · {relativeDay(milestone.plannedDate, today)}
                            </span>
                          </>
                        ) : (
                          <span className="text-ink-mute">{item.billing === "MONTHLY" ? "laufend" : "–"}</span>
                        )}
                      </td>
                      {perms.finance && (
                        <td className="r">
                          <Money cents={item.netCents} />
                          {item.billing === "MONTHLY" && <span className="block text-xs text-ink-mute">je Monat</span>}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Section>

        <Section id="warten" title="Wer wartet auf wen?" description={blockers.length ? "Jede Zeile nennt die Ursache, wie lange sie besteht und was dadurch stillsteht." : undefined} className="scroll-mt-28">
          <WaitingList items={waiting} today={today} empty="Niemand wartet. In diesem Auftrag ist nichts blockiert." />
        </Section>

        <Section title="Meilensteine" actions={<Link href={`${base}/aufgaben`} className="link text-sm">Aufgaben und Termine</Link>}>
          {order.milestones.length === 0 ? (
            <p className="text-sm text-ink-mute">Für diesen Auftrag sind keine Meilensteine geplant.</p>
          ) : (
            <ol className="border-y border-line">
              {order.milestones.map((m) => {
                const reasons = blockedMilestones.get(m.id) ?? [];
                const late = m.status === "PLANNED" && !!m.plannedDate && m.plannedDate < today;
                const slip = m.plannedDate && m.baselineDate ? daysBetween(m.baselineDate, m.plannedDate) : 0;
                return (
                  <li key={m.id} className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-x-4 border-b border-line py-2.5 last:border-b-0 sm:grid-cols-[5.25rem_minmax(0,1fr)_auto] sm:items-baseline">
                    <span className={`num text-sm ${late ? "font-semibold text-red" : m.status === "DONE" ? "text-ink-mute" : "text-ink"}`}>{formatDay(m.plannedDate)}</span>
                    <div className="min-w-0">
                      <p className={`[overflow-wrap:anywhere] ${m.status === "DONE" ? "text-ink-mute" : "font-medium text-ink"}`}>{m.title}</p>
                      {m.status === "PLANNED" && reasons.length > 0 && <p className="mt-0.5 text-xs text-amber [overflow-wrap:anywhere]">Gefährdet: {reasons.join("; ")}</p>}
                      {m.status === "PLANNED" && slip > 0 && <p className="mt-0.5 text-xs text-ink-mute">ursprünglich {formatDay(m.baselineDate)} · {slip} Tage verschoben</p>}
                    </div>
                    <span className="col-start-2 sm:col-start-auto">
                      {m.status === "DONE" ? <State tone="ok">Erreicht</State> : late ? <State tone="bad">{relativeDay(m.plannedDate, today)}</State> : reasons.length > 0 ? <State tone="warn">Gefährdet</State> : <State tone="open">{relativeDay(m.plannedDate, today)}</State>}
                    </span>
                  </li>
                );
              })}
            </ol>
          )}
        </Section>
      </div>

      <aside className="min-w-0 space-y-8 xl:border-l xl:border-line xl:pl-8">
        <Section title="Agentur" actions={<Link href={`${base}/team`} className="link text-sm">Team und Befugnisse</Link>}>
          <ul className="space-y-2.5">
            {[...(order.leadUser ? [{ user: { ...order.leadUser, role: null as string | null }, role: "Verantwortlich" }] : []), ...order.members.filter((m) => m.userId !== order.leadUserId).map((m) => ({ user: m.user, role: m.role }))].map(({ user, role }) => (
              <li key={user.id} className="text-base">
                <Person name={user.name} sub={`${role}${user.role === "FREELANCER" ? ` · ${ROLE_LABELS.FREELANCER}` : ""}`} size={26} />
              </li>
            ))}
          </ul>
        </Section>

        <Section title="Beim Kunden">
          <ul className="space-y-3">
            {order.contacts
              .filter((c) => !c.contact.archivedAt)
              .map((c) => {
                const rights = [c.canApprove ? "gibt frei" : null, c.canApproveBudget ? "entscheidet über Budget" : null, c.canProvideMaterial ? "liefert Material" : null, c.receivesInvoices ? "erhält Rechnungen" : null].filter(Boolean);
                return (
                  <li key={c.id} className="text-base">
                    <Person name={`${c.contact.firstName} ${c.contact.lastName}`} sub={c.roleLabel ?? c.contact.position ?? undefined} size={26} tone="client" />
                    <p className="ml-[2.125rem] mt-0.5 text-xs text-ink-mute">
                      {rights.length ? rights.join(" · ") : "ohne Befugnisse in diesem Auftrag"}
                      {!c.portalAccess ? " · kein Portalzugang" : !c.contact.user ? " · noch nicht eingeladen" : ""}
                    </p>
                  </li>
                );
              })}
          </ul>
        </Section>

        <Section
          title="Zuletzt"
          actions={
            <Dialog trigger={<><Icon name="plus" size={12} /> Festhalten</>} triggerClassName="btn btn-secondary btn-sm" title="Im Verlauf festhalten" description="Notizen sind intern. Der Kunde sieht sie nicht.">
              <ActionForm action={addNoteAction} className="space-y-4" resetOnSuccess>
                <input type="hidden" name="orderId" value={order.id} />
                <SelectField label="Art" name="type" defaultValue="NOTE">
                  <option value="NOTE">Notiz</option>
                  <option value="CALL">Telefonat</option>
                  <option value="CUSTOMER_REQUEST">Kundenwunsch</option>
                  <option value="DECISION">Entscheidung</option>
                  <option value="COMMITMENT">Zusage an den Kunden</option>
                </SelectField>
                <Field label="Worum geht es?" name="title" required maxLength={200} data-autofocus />
                <TextArea label="Einzelheiten" name="body" rows={4} maxLength={4000} />
                <Field label="Zugesagt bis" name="dueDate" type="date" hint="Nur bei einer Zusage: Sie erscheint zum Termin in „Heute“." />
                <DialogActions>
                  <SubmitButton pendingLabel="Speichert …">Festhalten</SubmitButton>
                </DialogActions>
              </ActionForm>
            </Dialog>
          }
        >
          <ActivityFeed items={redactEntries(user, activities)} compact empty="In diesem Auftrag ist noch nichts festgehalten." />
          {activities.length > 0 && (
            <p className="mt-3">
              <Link href={`${base}/verlauf`} className="link text-sm">
                Ganzen Verlauf ansehen
              </Link>
            </p>
          )}
        </Section>

        <p className="border-t border-line pt-4">
          <Link href={`${base}/abschluss`} className="link text-sm">
            Abschluss und Übergabe
          </Link>
        </p>
      </aside>
    </div>
  );
}
