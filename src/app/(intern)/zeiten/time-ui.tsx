"use client";

import { useEffect, useMemo, useState } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { TIME_KIND } from "@/lib/labels";
import { deleteTimeAction, discardTimerAction, logTimeAction, startTimerAction, stopTimerAction, updateTimeAction } from "./actions";
import type { BookingOptions, BookingOrder, EntryRow } from "./data";

// Formulare der Zeiterfassung: Ziel der Buchung (Auftrag → Leistung → Aufgabe), Zeitmessung,
// Nachtrag und Bearbeiten. Was gebucht werden darf, prüfen die Aktionen auf dem Server erneut.

const hm = (minutes: number) => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;

interface TargetInitial {
  orderId?: string | null;
  orderItemId?: string | null;
  taskId?: string | null;
  companyId?: string | null;
  activityType?: string;
  kind?: string;
}

/** Auftrag, Leistung, Aufgabe, Kunde, Leistungsart und Art einer Buchung. */
function TargetFields({ options, activityTypes, initial, known }: { options: BookingOptions; activityTypes: string[]; initial?: TargetInitial; known?: BookingOrder | null }) {
  const orders = useMemo(() => {
    if (!known) return options.orders;
    const listed = options.orders.find((o) => o.id === known.id);
    if (!listed) return [known, ...options.orders];
    // Erledigte Aufgabe oder beendete Leistung eines bestehenden Eintrags bleibt wählbar.
    const merged = { ...listed, items: [...listed.items, ...known.items.filter((i) => !listed.items.some((x) => x.id === i.id))], tasks: [...listed.tasks, ...known.tasks.filter((t) => !listed.tasks.some((x) => x.id === t.id))] };
    return options.orders.map((o) => (o.id === merged.id ? merged : o));
  }, [options.orders, known]);
  const only = options.requireOrder && orders.length === 1 ? orders[0] : null;
  const [orderId, setOrderId] = useState(initial?.orderId ?? only?.id ?? "");
  const [itemId, setItemId] = useState(initial?.orderItemId ?? (only && !initial && only.items.length === 1 ? only.items[0].id : ""));
  const [taskId, setTaskId] = useState(initial?.taskId ?? "");
  const order = orders.find((o) => o.id === orderId) ?? null;
  const tasks = order ? order.tasks.filter((t) => !itemId || !t.itemId || t.itemId === itemId) : [];
  const item = order?.items.find((i) => i.id === itemId) ?? null;

  const pickOrder = (id: string) => {
    setOrderId(id);
    const next = orders.find((o) => o.id === id);
    setItemId(next && next.items.length === 1 ? next.items[0].id : "");
    setTaskId("");
  };
  const pickTask = (id: string) => {
    setTaskId(id);
    const task = order?.tasks.find((t) => t.id === id);
    if (task?.itemId) setItemId(task.itemId);
  };

  return (
    <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
      <SelectField label="Auftrag" name="orderId" value={orderId} onChange={(e) => pickOrder(e.target.value)} required={options.requireOrder} className="sm:col-span-2">
        <option value="">{options.requireOrder ? "Bitte wählen" : "Ohne Auftrag"}</option>
        {orders.map((o) => (
          <option key={o.id} value={o.id}>
            {o.number} · {o.company} – {o.title}
          </option>
        ))}
      </SelectField>
      {order && order.items.length > 0 && (
        <SelectField label="Leistung" name="orderItemId" value={itemId} onChange={(e) => { setItemId(e.target.value); setTaskId(""); }} hint={item?.care ? "Betreuung: Abrechenbare Zeit zählt gegen das Kontingent des Monats." : undefined}>
          <option value="">Ohne Zuordnung</option>
          {order.items.map((i) => (
            <option key={i.id} value={i.id}>
              {i.title}
              {i.care ? " (Betreuung)" : ""}
            </option>
          ))}
        </SelectField>
      )}
      {order && tasks.length > 0 && (
        <SelectField label="Aufgabe" name="taskId" value={taskId} onChange={(e) => pickTask(e.target.value)}>
          <option value="">Keine Aufgabe</option>
          {tasks.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
            </option>
          ))}
        </SelectField>
      )}
      {!order && !options.requireOrder && options.companies.length > 0 && (
        <SelectField label="Kunde" name="companyId" defaultValue={initial?.companyId ?? ""} className="sm:col-span-2">
          <option value="">Kein Kunde (interne Zeit)</option>
          {options.companies.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </SelectField>
      )}
      <SelectField label="Leistungsart" name="activityType" defaultValue={initial?.activityType ?? "Allgemein"}>
        {activityTypes.map((a) => (
          <option key={a} value={a}>
            {a}
          </option>
        ))}
      </SelectField>
      <SelectField label="Art" name="kind" defaultValue={initial?.kind ?? "BILLABLE"} hint="Kulanz und Internes zählen nicht gegen ein Kontingent.">
        {Object.entries(TIME_KIND).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </SelectField>
    </div>
  );
}

function NoOrderNote() {
  return <p className="notice notice-warn text-sm">Ihnen ist derzeit kein laufender Auftrag zugewiesen. Bitte wenden Sie sich an die Projektleitung.</p>;
}

export function StartTimerDialog({ options, activityTypes, replaces }: { options: BookingOptions; activityTypes: string[]; replaces: boolean }) {
  return (
    <Dialog
      trigger={<><Icon name="play" size={12} /> Zeitmessung starten</>}
      triggerClassName="btn btn-secondary"
      title="Zeitmessung starten"
      description={replaces ? "Die laufende Messung wird dabei gestoppt und gebucht – es läuft immer nur eine." : "Die Messung läuft weiter, wenn Sie die Seite wechseln. Sie stoppen sie hier oder in der Kopfleiste."}
    >
      {options.requireOrder && options.orders.length === 0 ? (
        <NoOrderNote />
      ) : (
        <ActionForm action={startTimerAction} className="space-y-4">
          <Field label="Woran arbeiten Sie?" name="description" required maxLength={300} data-autofocus placeholder="z. B. Suchbegriffe prüfen" />
          <TargetFields options={options} activityTypes={activityTypes} />
          <DialogActions>
            <SubmitButton pendingLabel="Startet …">Zeitmessung starten</SubmitButton>
          </DialogActions>
        </ActionForm>
      )}
    </Dialog>
  );
}

export function ManualEntryDialog({ options, activityTypes, today, people, selfId, defaultDate }: { options: BookingOptions; activityTypes: string[]; today: string; people: { id: string; name: string }[]; selfId: string; defaultDate?: string }) {
  return (
    <Dialog trigger={<><Icon name="plus" size={12} /> Zeit nachtragen</>} triggerClassName="btn btn-primary" title="Zeit nachtragen" description="Dauer als Stunden (1,5) oder Stunden:Minuten (1:30).">
      {options.requireOrder && options.orders.length === 0 ? (
        <NoOrderNote />
      ) : (
        <ActionForm action={logTimeAction} className="space-y-4" resetOnSuccess>
          <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
            <Field label="Datum" name="date" type="date" required defaultValue={defaultDate ?? today} max={today} />
            <Field label="Dauer" name="hours" required inputMode="decimal" placeholder="1:30" data-autofocus />
          </div>
          <Field label="Beschreibung" name="description" required maxLength={300} placeholder="Woran wurde gearbeitet?" />
          {people.length > 0 && (
            <SelectField label="Person" name="userId" defaultValue={selfId} hint="Für andere buchen Sie mit dem Recht „Alle Zeiten ansehen“.">
              {people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </SelectField>
          )}
          <TargetFields options={options} activityTypes={activityTypes} />
          <DialogActions>
            <SubmitButton pendingLabel="Wird gebucht …">Zeit buchen</SubmitButton>
          </DialogActions>
        </ActionForm>
      )}
    </Dialog>
  );
}

function Elapsed({ startedAt, initial }: { startedAt: string; initial: number }) {
  const [minutes, setMinutes] = useState(initial);
  useEffect(() => {
    const id = window.setInterval(() => setMinutes(Math.max(0, Math.floor((Date.now() - new Date(startedAt).getTime()) / 60000))), 15000);
    return () => window.clearInterval(id);
  }, [startedAt]);
  return <span className="num">{hm(minutes)}</span>;
}

export interface RunningView {
  startedAt: string;
  elapsedMinutes: number;
  since: string;
  description: string;
  target: string | null;
  kind: string;
}

/** Die laufende Zeitmessung: Dauer, Ziel und die bewusste Entscheidung „stoppen und buchen“ oder „verwerfen“. */
export function RunningPanel({ running }: { running: RunningView }) {
  return (
    <section aria-label="Laufende Zeitmessung" className="panel mb-8 px-4 py-3.5">
      <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
        <div className="min-w-0">
          <p className="label flex items-center gap-1.5">
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-cobalt" aria-hidden="true" /> Zeitmessung läuft
          </p>
          <p className="mt-1 text-2xl">
            <Elapsed key={running.startedAt} startedAt={running.startedAt} initial={running.elapsedMinutes} /> <span className="text-base text-ink-mute">Std. · seit {running.since} Uhr</span>
          </p>
          <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">{[running.target, running.kind !== "BILLABLE" ? TIME_KIND[running.kind] : null].filter(Boolean).join(" · ") || "Ohne Auftrag"}</p>
        </div>
        <ActionForm action={stopTimerAction} className="flex w-full flex-wrap items-end gap-2 sm:w-auto" errorAsToast>
          <Field label="Beschreibung" name="description" defaultValue={running.description} maxLength={300} className="min-w-0 flex-1 sm:w-72 sm:flex-none" />
          <SubmitButton pendingLabel="Wird gebucht …">Stoppen und buchen</SubmitButton>
        </ActionForm>
      </div>
      <div className="mt-2">
        <ActionButton action={discardTimerAction} className="link text-sm" confirm="Zeitmessung verwerfen? Es wird nichts gebucht.">
          Verwerfen, ohne zu buchen
        </ActionButton>
      </div>
    </section>
  );
}

/** Zeilen gebuchter Einträge mit Bearbeiten und Löschen. Abgerechnete Einträge sind gesperrt. */
export function EntryList({ entries, options, activityTypes, today, selfId, manageOthers, showPerson, showDate }: { entries: EntryRow[]; options: BookingOptions; activityTypes: string[]; today: string; selfId: string; manageOthers: boolean; showPerson?: boolean; showDate?: boolean }) {
  const [editing, setEditing] = useState<EntryRow | null>(null);
  const known: BookingOrder | null =
    editing?.orderId && editing.orderNumber
      ? {
          id: editing.orderId,
          number: editing.orderNumber,
          title: editing.orderTitle ?? "",
          company: editing.company ?? "",
          items: editing.orderItemId ? [{ id: editing.orderItemId, title: editing.itemTitle ?? "Leistung", care: editing.care }] : [],
          tasks: editing.taskId ? [{ id: editing.taskId, title: editing.taskTitle ?? "Aufgabe", itemId: editing.orderItemId }] : [],
        }
      : null;
  const dayLabel = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("de-DE", { timeZone: "UTC", weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" });
  return (
    <>
      <ul className="divide-y divide-line">
        {entries.map((e) => {
          const editable = !e.billed && (e.userId === selfId || manageOthers);
          const where = e.orderNumber ? `${e.orderNumber} ${e.company ?? ""}`.trim() : (e.company ?? "Intern");
          const meta = [showPerson ? e.userName : null, where, e.taskTitle ?? e.itemTitle, e.activityType !== "Allgemein" ? e.activityType : null].filter(Boolean).join(" · ");
          return (
            <li key={e.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 py-2.5">
              <div className="min-w-0">
                {showDate && <p className="num text-xs text-ink-mute">{dayLabel(e.date)}</p>}
                <p className="[overflow-wrap:anywhere]">{e.description}</p>
                <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
                  {meta}
                  {e.kind !== "BILLABLE" && <span className="ml-2 whitespace-nowrap rounded-xs bg-well px-1.5 py-px text-xs text-ink-soft">{TIME_KIND[e.kind]}</span>}
                </p>
              </div>
              <div className="flex items-center gap-0.5">
                <span className="num mr-1.5 min-w-11 text-right font-medium">{hm(e.minutes)}</span>
                {editable ? (
                  <>
                    <button type="button" className="btn btn-quiet btn-icon btn-sm" aria-label={`Eintrag „${e.description}“ bearbeiten`} title="Bearbeiten" onClick={() => setEditing(e)}>
                      <Icon name="edit" size={14} />
                    </button>
                    <ActionButton action={deleteTimeAction} fields={{ entryId: e.id }} className="btn btn-quiet btn-icon btn-sm" confirm={`Eintrag „${e.description}“ (${hm(e.minutes)} Std.) löschen?`} ariaLabel={`Eintrag „${e.description}“ löschen`} title="Löschen">
                      <Icon name="trash" size={14} />
                    </ActionButton>
                  </>
                ) : (
                  <span className="flex h-7 w-[3.75rem] items-center justify-center text-ink-faint" title={e.billed ? "Bereits abgerechnet – nicht mehr änderbar" : "Eintrag einer anderen Person"}>
                    {e.billed && <Icon name="lock" size={13} aria-label="Abgerechnet" />}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <Dialog open={!!editing} onOpenChange={(open) => !open && setEditing(null)} title="Zeiteintrag bearbeiten" description={editing && editing.userId !== selfId ? `Eintrag von ${editing.userName}` : undefined}>
        {editing && (
          <ActionForm key={editing.id} action={updateTimeAction} className="space-y-4" onSuccess={() => setEditing(null)}>
            <input type="hidden" name="entryId" value={editing.id} />
            <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
              <Field label="Datum" name="date" type="date" required defaultValue={editing.date} max={today} />
              <Field label="Dauer" name="hours" required inputMode="decimal" defaultValue={hm(editing.minutes)} data-autofocus />
            </div>
            <Field label="Beschreibung" name="description" required maxLength={300} defaultValue={editing.description} />
            <TargetFields options={options} activityTypes={activityTypes} known={known} initial={{ orderId: editing.orderId, orderItemId: editing.orderItemId, taskId: editing.taskId, companyId: editing.companyId, activityType: editing.activityType, kind: editing.kind }} />
            <DialogActions>
              <SubmitButton pendingLabel="Wird gespeichert …">Speichern</SubmitButton>
            </DialogActions>
          </ActionForm>
        )}
      </Dialog>
    </>
  );
}
