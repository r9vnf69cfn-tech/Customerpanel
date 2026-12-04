import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { NavTabs, type TabItem } from "@/components/ui/nav-tabs";
import { State } from "@/components/ui/page";
import { Person } from "@/components/ui/person";
import { clock, daysBetween, formatDay, formatDayWeekday, isoDay, relativeDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { ORDER_KIND, ORDER_STATUS } from "@/lib/labels";
import { pauseOrderAction, setNextStepAction, startOrderAction, updateHeaderAction } from "./actions";
import { loadNextDate, loadOrderBlockers, loadOrderCounts, loadOrderFile } from "./data";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const { order } = await loadOrderFile(id);
  return { title: `${order.number} ${order.title}` };
}

export default async function OrderFileLayout({ children, params }: { children: ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { order, perms, today } = await loadOrderFile(id);
  const [counts, blockers, next] = await Promise.all([loadOrderCounts(id), loadOrderBlockers(id), loadNextDate(id)]);
  const staff = perms.manage ? await db.user.findMany({ where: { active: true, role: { in: ["OWNER", "PROJECT_LEAD", "STAFF"] } }, select: { id: true, name: true }, orderBy: { name: "asc" } }) : [];

  const base = `/auftraege/${order.id}`;
  const status = ORDER_STATUS[order.status];
  const open = order.status === "PREPARING" || order.status === "ACTIVE" || order.status === "PAUSED";
  const fee = order.items.filter((i) => i.costKind === "FEE" && i.status !== "CANCELLED");
  const has = (domain: string) => fee.some((i) => i.domain === domain);
  const team = [...new Map([...(order.leadUser ? [order.leadUser] : []), ...order.members.map((m) => m.user)].map((u) => [u.id, u])).values()];
  const stepOwner = team.find((u) => u.id === order.nextStepOwnerId) ?? null;

  const tabs: TabItem[] = [
    { href: base, label: "Übersicht", exact: true },
    { href: `${base}/umfang`, label: "Umfang", count: counts.changes, tone: "warn" },
    { href: `${base}/aufgaben`, label: "Aufgaben", count: counts.tasks },
    { href: `${base}/material`, label: "Material", count: counts.material, tone: "warn" },
    { href: `${base}/freigaben`, label: "Freigaben", count: counts.approvals, tone: "warn" },
    ...(perms.finance ? [{ href: `${base}/finanzen`, label: "Finanzen" }] : []),
    ...(has("WEBSITE") ? [{ href: `${base}/website`, label: "Website" }] : []),
    ...(has("GOOGLE_ADS") ? [{ href: `${base}/google-ads`, label: "Google Ads" }] : []),
    ...(has("META_ADS") ? [{ href: `${base}/meta-ads`, label: "Meta Ads" }] : []),
    ...(order.items.some((i) => i.contract) ? [{ href: `${base}/betreuung`, label: "Betreuung" }] : []),
    { href: `${base}/dateien`, label: "Dateien" },
    { href: `${base}/verlauf`, label: "Verlauf" },
  ];

  // Nächster fester Termin: Meilenstein oder Besprechung – was früher liegt.
  const meetingDay = next.meeting ? toDay(next.meeting.scheduledAt) : null;
  const milestoneFirst = next.milestone?.plannedDate && (!meetingDay || next.milestone.plannedDate <= meetingDay);
  const nextDate = milestoneFirst
    ? { day: next.milestone!.plannedDate!, title: next.milestone!.title, time: null as string | null }
    : next.meeting
      ? { day: meetingDay!, title: next.meeting.title, time: clock(next.meeting.scheduledAt) }
      : null;
  const firstBaseline = order.milestones.map((m) => m.baselineDate).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0];
  const slipDays = order.targetDate && firstBaseline ? daysBetween(firstBaseline, order.targetDate) : 0;

  // Im Arbeitsschritt zuerst, was wir selbst lösen können, dann worauf wir warten.
  const causes = [...new Map(blockers.map((b) => [b.href, b])).values()].sort((a, b) => (a.waitingOn === b.waitingOn ? a.since.getTime() - b.since.getTime() : a.waitingOn === "AGENCY" ? -1 : 1));
  const stepOverdue = !!order.nextStepDue && order.nextStepDue < today;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Link href="/auftraege" className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={12} /> Aufträge
        </Link>
        <Link href={`/assistent?auftrag=${order.id}`} className="btn btn-quiet btn-sm ml-auto">
          <Icon name="sparkle" size={13} /> Assistent
        </Link>
        {perms.manage && (
          <div className="flex flex-wrap items-center gap-1">
            <Dialog trigger={<><Icon name="edit" size={13} /> Kopfdaten bearbeiten</>} triggerClassName="btn btn-quiet btn-sm" title="Kopfdaten des Auftrags" wide>
              <ActionForm action={updateHeaderAction} className="grid gap-4 sm:grid-cols-2">
                <input type="hidden" name="orderId" value={order.id} />
                <input type="hidden" name="version" value={order.lockVersion} />
                <Field label="Titel" name="title" defaultValue={order.title} required maxLength={160} className="sm:col-span-2" data-autofocus />
                <TextArea label="Vereinbartes Ergebnis" name="promisedOutcome" defaultValue={order.promisedOutcome} rows={3} maxLength={600} className="sm:col-span-2" hint="Ein Satz, der sagt, was der Kunde am Ende in der Hand hat." />
                <SelectField label="Verantwortlich" name="leadUserId" defaultValue={order.leadUserId ?? ""} required>
                  {!order.leadUserId && <option value="">Bitte wählen</option>}
                  {staff.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.name}
                    </option>
                  ))}
                </SelectField>
                <Field label="Zieltermin" name="targetDate" type="date" defaultValue={isoDay(order.targetDate)} />
                <Field label="Zahlungsziel in Tagen" name="paymentTermDays" type="number" min={0} max={120} defaultValue={order.paymentTermDays} required hint="Gilt für künftige Rechnungen dieses Auftrags." />
                <TextArea label="Interne Notiz" name="internalNotes" defaultValue={order.internalNotes ?? ""} rows={3} maxLength={4000} className="sm:col-span-2" hint="Nur für die Agentur sichtbar." />
                <div className="sm:col-span-2">
                  <DialogActions>
                    <SubmitButton pendingLabel="Speichert …">Auftrag speichern</SubmitButton>
                  </DialogActions>
                </div>
              </ActionForm>
            </Dialog>
            {order.status === "ACTIVE" && (
              <Dialog trigger={<><Icon name="pause" size={13} /> Pausieren</>} triggerClassName="btn btn-quiet btn-sm" title="Auftrag pausieren" description="Fristen laufen weiter, der Auftrag erscheint aber nicht mehr in der Tagesplanung.">
                <ActionForm action={pauseOrderAction}>
                  <input type="hidden" name="orderId" value={order.id} />
                  <TextArea label="Grund der Pause" name="reason" required rows={3} maxLength={500} data-autofocus />
                  <DialogActions>
                    <SubmitButton pendingLabel="Pausiert …">Auftrag pausieren</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
          </div>
        )}
      </div>

      <header className="grid gap-x-10 gap-y-5 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="label num">{order.number}</span>
            <span className="label">{ORDER_KIND[order.kind]}</span>
            <State tone={status.tone}>{status.label}</State>
          </p>
          <h1 className="mt-1.5 text-2xl [overflow-wrap:anywhere]">{order.title}</h1>
          <p className="mt-0.5 text-md text-ink-soft [overflow-wrap:anywhere]">
            {perms.customers ? (
              <Link href={`/kunden/${order.company.id}`} className="underline decoration-line-strong underline-offset-[3px] hover:decoration-ink">
                {order.company.name}
              </Link>
            ) : (
              order.company.name
            )}
            {order.brand && order.brand.name !== order.company.name.split(" ")[0] && <span className="text-ink-mute"> · Marke {order.brand.name}</span>}
          </p>
          {order.promisedOutcome && (
            <div className="mt-4">
              <p className="label">Vereinbartes Ergebnis</p>
              <p className="statement mt-1 max-w-4xl text-2xl text-ink [overflow-wrap:anywhere]">{order.promisedOutcome}</p>
            </div>
          )}
        </div>
        <dl className="grid grid-cols-2 content-start gap-x-6 gap-y-3 lg:grid-cols-1 lg:border-l lg:border-line lg:pl-8">
          <div className="min-w-0">
            <dt className="label">Verantwortlich</dt>
            <dd className="mt-1 text-base">{order.leadUser ? <Person name={order.leadUser.name} sub={order.leadUser.title} /> : <span className="text-red">Niemand festgelegt</span>}</dd>
          </div>
          <div className="min-w-0">
            <dt className="label">Nächster Termin</dt>
            <dd className="mt-1 text-base [overflow-wrap:anywhere]">
              {nextDate ? (
                <>
                  <span className={`num font-medium ${nextDate.day < today ? "text-red" : ""}`}>
                    {formatDayWeekday(nextDate.day)}
                    {nextDate.time ? `, ${nextDate.time}` : ""}
                  </span>
                  <span className="block text-sm text-ink-mute">
                    {nextDate.title} · {relativeDay(nextDate.day, today)}
                  </span>
                </>
              ) : (
                <span className="text-ink-mute">Kein Termin geplant</span>
              )}
            </dd>
          </div>
          {order.targetDate && (
            <div className="min-w-0">
              <dt className="label">Zieltermin</dt>
              <dd className="mt-1 text-base">
                <span className="num">{formatDay(order.targetDate)}</span>
                {slipDays > 0 && <span className="block text-sm text-amber">{slipDays} Tage später als zugesagt ({formatDay(firstBaseline)})</span>}
              </dd>
            </div>
          )}
        </dl>
      </header>

      <section aria-label="Aktueller Arbeitsschritt" className="mt-6 rounded-md border border-line bg-sheet">
        <div className="grid gap-x-6 gap-y-2 border-l-[3px] border-cobalt px-4 py-3 sm:grid-cols-[4.5rem_minmax(0,1fr)_auto] sm:items-baseline">
          <p className="label pt-0.5">Jetzt</p>
          <div className="min-w-0">
            {order.status === "PREPARING" ? (
              <p className="text-md text-ink">Der Auftrag ist in Vorbereitung{order.startDate ? ` und startet am ${formatDay(order.startDate)}` : ""}.</p>
            ) : order.status === "PAUSED" ? (
              <p className="text-md text-ink">Der Auftrag ist pausiert.</p>
            ) : order.status === "COMPLETED" ? (
              <p className="text-md text-ink">Abgeschlossen am {formatDay(order.completedAt ? toDay(order.completedAt) : null)}.</p>
            ) : order.status === "CANCELLED" ? (
              <p className="text-md text-ink">Der Auftrag wurde storniert.</p>
            ) : order.nextStep ? (
              <>
                <p className="text-md font-medium text-ink [overflow-wrap:anywhere]">{order.nextStep}</p>
                <p className="mt-0.5 text-sm text-ink-mute">
                  {stepOwner?.name ?? order.leadUser?.name ?? "Niemand zugeordnet"}
                  {order.nextStepDue && (
                    <>
                      {" · "}
                      <span className={`num ${stepOverdue ? "font-medium text-red" : ""}`}>
                        bis {formatDayWeekday(order.nextStepDue)} ({relativeDay(order.nextStepDue, today)})
                      </span>
                    </>
                  )}
                </p>
              </>
            ) : (
              <p className="text-md text-ink-soft">Für diesen Auftrag ist kein nächster Schritt festgelegt.</p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {perms.manage && (order.status === "PREPARING" || order.status === "PAUSED") && (
              <ActionButton action={startOrderAction} fields={{ orderId: order.id }} className="btn btn-primary btn-sm">
                {order.status === "PAUSED" ? "Auftrag fortsetzen" : "Auftrag jetzt starten"}
              </ActionButton>
            )}
            {open && order.status !== "PREPARING" && (perms.manage || perms.tasks) && (
              <Dialog trigger={order.nextStep ? "Schritt ändern" : "Nächsten Schritt festlegen"} triggerClassName={order.nextStep ? "btn btn-secondary btn-sm" : "btn btn-primary btn-sm"} title="Nächster Schritt" description="Was passiert als Nächstes, wer macht es und bis wann?">
                <ActionForm action={setNextStepAction} className="grid gap-4 sm:grid-cols-2">
                  <input type="hidden" name="orderId" value={order.id} />
                  <input type="hidden" name="version" value={order.lockVersion} />
                  <TextArea label="Nächster Schritt" name="nextStep" defaultValue={order.nextStep ?? ""} rows={2} maxLength={240} className="sm:col-span-2" data-autofocus hint="Leer lassen, um den Schritt zu entfernen." />
                  <SelectField label="Wer" name="nextStepOwnerId" defaultValue={order.nextStepOwnerId ?? order.leadUserId ?? ""}>
                    {team.map((person) => (
                      <option key={person.id} value={person.id}>
                        {person.name}
                      </option>
                    ))}
                  </SelectField>
                  <Field label="Bis wann" name="nextStepDue" type="date" defaultValue={isoDay(order.nextStepDue)} />
                  <div className="sm:col-span-2">
                    <DialogActions>
                      <SubmitButton pendingLabel="Speichert …">Schritt speichern</SubmitButton>
                    </DialogActions>
                  </div>
                </ActionForm>
              </Dialog>
            )}
          </div>
          {open && causes.length > 0 && (
            <ul className="space-y-1 border-t border-line pt-2 sm:col-span-2 sm:col-start-2">
              {causes.slice(0, 2).map((b) => (
                <li key={b.id} className="flex flex-wrap items-baseline gap-x-2 text-sm">
                  <span className={`inline-block h-[7px] w-[7px] flex-none -translate-y-px ${b.waitingOn === "AGENCY" ? "bg-cobalt" : "bg-amber-mark"}`} aria-hidden="true" />
                  <span className="text-ink-soft [overflow-wrap:anywhere]">
                    {b.milestoneTitle ? `Für „${b.milestoneTitle}“: ` : ""}
                    {b.reason}
                  </span>
                  <span className="num text-ink-mute">{relativeDay(b.since, today, "since")}</span>
                  <Link href={b.href} className="link inline-flex items-center gap-1">
                    Öffnen <Icon name="arrow-right" size={11} />
                  </Link>
                </li>
              ))}
              {causes.length > 2 && (
                <li className="text-sm">
                  <Link href={`${base}#warten`} className="text-ink-mute underline decoration-line-strong underline-offset-2 hover:text-ink">
                    {causes.length - 2} weitere offene Punkte
                  </Link>
                </li>
              )}
            </ul>
          )}
        </div>
      </section>

      <div className="mt-5">
        <NavTabs items={tabs} label="Bereiche des Auftrags" />
      </div>
      <div className="pt-6">{children}</div>
    </div>
  );
}
