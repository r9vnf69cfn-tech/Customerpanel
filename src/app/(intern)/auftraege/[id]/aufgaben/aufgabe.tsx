import Link from "next/link";
import type { ReactNode } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Fact, Meter, State } from "@/components/ui/page";
import { Person } from "@/components/ui/person";
import { formatDay, formatInstant, formatMonth, isoDay, relativeDay } from "@/lib/dates";
import { TASK_STATUS, TIME_KIND } from "@/lib/labels";
import { formatDuration, formatHoursDecimal } from "@/lib/money";
import { ACTIVITY_TYPES } from "@/server/time";
import { addChecklistAction, addDependencyAction, deleteTaskAction, logTaskTimeAction, removeDependencyAction, updateTaskAction } from "./actions";
import { hm } from "./anzeige";
import { ChecklistItem, RevealOnOpen, StatusButton } from "./bausteine";
import type { TaskDetail } from "./data";

// Akte einer Aufgabe: neben Liste, Board oder Kalender – auf schmalen Bildschirmen an ihrer Stelle.

export interface TaskSheetRights {
  /** `tasks.manage`: Frist, Zuständigkeit, Abhängigkeiten, Entfallen, Löschen. */
  manage: boolean;
  /** `portal.publish`: Sichtbarkeit für den Kunden. */
  publish: boolean;
  /** `time.track`: Zeit buchen. */
  time: boolean;
}

interface Props {
  task: TaskDetail;
  orderBase: string;
  today: Date;
  rights: TaskSheetRights;
  team: { id: string; name: string }[];
  milestones: { id: string; title: string; status: string }[];
  items: { id: string; title: string }[];
  /** Aufgaben des Auftrags, die als Vorgänger wählbar sind. */
  options: { id: string; title: string; status: string }[];
  closeHref: string;
  /** Rückweg auf schmalen Bildschirmen: zurück zur Zeile der Aufgabe. */
  backHref: string;
  /** Filterparameter für den Rückweg nach dem Löschen. */
  backQuery: string;
  taskHref: (taskId: string) => string;
  milestoneHref: (milestoneId: string) => string;
  shiftHref: string;
}

export const RECURRENCE_OPTIONS = [
  { value: "DAY:1", label: "täglich" },
  { value: "WEEK:1", label: "wöchentlich" },
  { value: "WEEK:2", label: "alle 2 Wochen" },
  { value: "MONTH:1", label: "monatlich" },
  { value: "MONTH:3", label: "alle 3 Monate" },
];

export function TaskSheet({ task, orderBase, today, rights, team, milestones, items, options, closeHref, backHref, backQuery, taskHref, milestoneHref, shiftHref }: Props) {
  const status = TASK_STATUS[task.status];
  const open = task.status === "TODO" || task.status === "DOING" || task.status === "REVIEW";
  const canWork = rights.manage || task.isOwn;
  const done = task.checklist.filter((c) => c.done).length;
  const over = task.estimateMinutes !== null && task.bookedMinutes > task.estimateMinutes;
  const recurrenceValue = task.recurrence ? `${task.recurrence.every}:${task.recurrence.interval}` : "";
  const recurrenceOptions = recurrenceValue && !RECURRENCE_OPTIONS.some((o) => o.value === recurrenceValue) ? [...RECURRENCE_OPTIONS, { value: recurrenceValue, label: task.recurrenceLabel ?? recurrenceValue }] : RECURRENCE_OPTIONS;
  const assignable = task.assignee && !team.some((p) => p.id === task.assignee!.id) ? [...team, task.assignee] : team;
  const selectableMilestones = milestones.filter((m) => m.status === "PLANNED" || m.id === task.milestone?.id);
  const candidates = options.filter((o) => o.id !== task.id && !task.dependsOn.some((d) => d.id === o.id));
  const origin = task.origin;
  const originHref =
    origin.type === "RECURRENCE" && origin.previous
      ? taskHref(origin.previous.id)
      : origin.type === "APPROVAL_REQUEST" && origin.sourceId
        ? `${orderBase}/freigaben/${origin.sourceId}`
        : origin.type === "APPROVAL_ITEM" || origin.type === "COMMENT"
          ? `${orderBase}/freigaben`
          : origin.type === "CHANGE_REQUEST"
            ? `${orderBase}/umfang${origin.sourceId ? `?nachtrag=${origin.sourceId}` : ""}`
            : origin.type === "CONTRACT_PERIOD"
              ? `${orderBase}/betreuung`
              : origin.type === "MEETING" && origin.sourceId
                ? `/kalender/termin/${origin.sourceId.split(":")[0]}`
                : null;
  const originText = origin.type === "RECURRENCE" && origin.previous ? `Wiederholung von „${origin.previous.title}“` : origin.type === "CONTRACT_PERIOD" && origin.period ? `${origin.label} · ${formatMonth(origin.period)}` : origin.label;

  return (
    <article id={`aufgabe-${task.id}`} aria-labelledby="aufgabe-titel" className="scroll-mt-20">
      <RevealOnOpen targetId={`aufgabe-${task.id}`} watch={task.id} />
      <Link href={backHref} className="link mb-3 inline-flex items-center gap-1 text-sm xl:hidden">
        <Icon name="arrow-left" size={12} /> Zurück zu den Aufgaben
      </Link>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="label">Aufgabe</p>
          <h2 id="aufgabe-titel" className={`mt-0.5 text-xl [overflow-wrap:anywhere] ${task.status === "CANCELLED" ? "text-ink-mute line-through decoration-line-strong" : ""}`}>
            {task.title}
          </h2>
        </div>
        <Link href={closeHref} scroll={false} className="btn btn-quiet btn-icon -mr-2 hidden flex-none xl:inline-flex" aria-label="Aufgabe schließen" title="Schließen">
          <Icon name="close" />
        </Link>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
        <State tone={status.tone}>{status.label}</State>
        {task.late && task.dueDate && <State tone="bad">{relativeDay(task.dueDate, today)}</State>}
        {task.status === "DONE" && task.completedAt && (
          <span className="text-sm text-ink-mute">
            am <span className="num">{formatInstant(task.completedAt)}</span>
            {task.completedBy ? ` von ${task.completedBy}` : ""}
          </span>
        )}
        {task.customerVisible && (
          <span className="inline-flex items-center gap-1.5 text-sm text-ink-mute">
            <Icon name="eye" size={13} /> für das Kundenportal freigegeben
          </span>
        )}
      </div>

      {task.holds.length > 0 && (
        <div className="notice notice-warn mt-3" role="status">
          <Icon name="lock" className="mt-0.5 flex-none" />
          <div className="min-w-0">
            <p className="font-medium">Wartet noch – Beginnen und Erledigen brauchen eine bewusste Bestätigung.</p>
            <ul className="mt-1 space-y-0.5">
              {task.holds.map((hold, index) => (
                <li key={index} className="[overflow-wrap:anywhere]">
                  <Link href={hold.href} className="underline decoration-amber-line underline-offset-2 hover:decoration-current">
                    {hold.text}
                  </Link>{" "}
                  {hold.kind !== "DEPENDENCY" && <span className="whitespace-nowrap">({hold.waitingOn === "CLIENT" ? "Kunde am Zug" : "Agentur am Zug"})</span>}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* Handlungen */}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {canWork && task.status === "TODO" && (
          <>
            <StatusButton taskId={task.id} status="DOING" className="btn btn-primary">
              Beginnen
            </StatusButton>
            <StatusButton taskId={task.id} status="DONE">
              <Icon name="check" size={13} /> Erledigen
            </StatusButton>
          </>
        )}
        {canWork && task.status === "DOING" && (
          <>
            <StatusButton taskId={task.id} status="DONE" className="btn btn-primary">
              <Icon name="check" size={13} /> Erledigen
            </StatusButton>
            <StatusButton taskId={task.id} status="REVIEW">
              Zur Prüfung geben
            </StatusButton>
          </>
        )}
        {canWork && task.status === "REVIEW" && (
          <>
            <StatusButton taskId={task.id} status="DONE" className="btn btn-primary">
              <Icon name="check" size={13} /> Erledigen
            </StatusButton>
            <StatusButton taskId={task.id} status="DOING">
              Zurück in Arbeit
            </StatusButton>
          </>
        )}
        {canWork && task.status === "DONE" && (
          <StatusButton taskId={task.id} status="TODO">
            Wieder öffnen
          </StatusButton>
        )}
        {rights.manage && task.status === "CANCELLED" && (
          <StatusButton taskId={task.id} status="TODO">
            Wieder aufnehmen
          </StatusButton>
        )}
        {canWork && (
          <Dialog trigger={<><Icon name="edit" size={13} /> Bearbeiten</>} title="Aufgabe bearbeiten" description={rights.manage ? undefined : "Frist, Zuständigkeit und Meilenstein ändert, wer Aufgaben verwalten darf."} wide>
            <ActionForm action={updateTaskAction}>
              <input type="hidden" name="taskId" value={task.id} />
              <input type="hidden" name="version" value={task.version} />
              <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
                <Field label="Aufgabe" name="title" required maxLength={200} defaultValue={task.title} data-autofocus className="sm:col-span-2" />
                {rights.manage && (
                  <>
                    <input type="hidden" name="plan" value="1" />
                    <SelectField label="Zuständig" name="assigneeId" defaultValue={task.assignee?.id ?? ""}>
                      <option value="">niemand</option>
                      {assignable.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </SelectField>
                    <Field label="Frist" name="dueDate" type="date" defaultValue={isoDay(task.dueDate)} hint={open && task.dueDate ? "Hängen andere Aufgaben daran? Dann besser „Termin verschieben“ – mit Vorschau." : undefined} />
                  </>
                )}
                <Field label="Beginn" name="startDate" type="date" defaultValue={isoDay(task.startDate)} />
                <Field label="Aufwand in Stunden" name="estimate" inputMode="decimal" defaultValue={formatHoursDecimal(task.estimateMinutes)} placeholder="z. B. 1,5 oder 1:30" />
                {rights.manage && (
                  <>
                    <SelectField label="Meilenstein" name="milestoneId" defaultValue={task.milestone?.id ?? ""}>
                      <option value="">ohne Meilenstein</option>
                      {selectableMilestones.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.title}
                        </option>
                      ))}
                    </SelectField>
                    <SelectField label="Leistung" name="orderItemId" defaultValue={task.orderItem?.id ?? ""}>
                      <option value="">keiner Leistung zugeordnet</option>
                      {items.map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.title}
                        </option>
                      ))}
                    </SelectField>
                    <SelectField label="Wiederholung" name="recurrence" defaultValue={recurrenceValue} hint="Beim Erledigen entsteht genau eine Folgeaufgabe.">
                      <option value="">einmalig</option>
                      {recurrenceOptions.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </SelectField>
                    <Field label="Wiederholen bis" name="recurrenceUntil" type="date" defaultValue={task.recurrence?.until ?? ""} hint="Leer: ohne Ende." />
                  </>
                )}
                <TextArea label="Beschreibung" name="description" rows={4} maxLength={5000} defaultValue={task.description} className="sm:col-span-2" />
                {rights.manage && rights.publish && (
                  <>
                    <input type="hidden" name="visibility" value="1" />
                    <CheckField
                      label="Für das Kundenportal freigeben"
                      name="customerVisible"
                      defaultChecked={task.customerVisible}
                      hint="Gibt Titel, Frist und Zustand frei. Beschreibung, Checkliste und Zeiten bleiben intern."
                      className="sm:col-span-2"
                    />
                  </>
                )}
              </div>
              <DialogActions>
                <SubmitButton pendingLabel="Speichert …">Aufgabe speichern</SubmitButton>
              </DialogActions>
            </ActionForm>
          </Dialog>
        )}
        {rights.manage && open && task.dueDate && (
          <Link href={shiftHref} className="btn btn-secondary">
            <Icon name="calendar" size={13} /> Termin verschieben
          </Link>
        )}
      </div>
      {!canWork && <p className="mt-3 text-sm text-ink-mute">Diese Aufgabe ist {task.assignee ? `${task.assignee.name} zugewiesen` : "niemandem zugewiesen"}. Ändern kann sie, wer zuständig ist oder Aufgaben verwalten darf.</p>}

      <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-line pt-4">
        <Fact label="Zuständig">{task.assignee ? <Person name={task.assignee.name} size={20} /> : <span className="text-ink-mute">niemand</span>}</Fact>
        <Fact label="Frist">
          {task.dueDate ? (
            <>
              <span className={`num ${task.late ? "font-semibold text-red" : ""}`}>{formatDay(task.dueDate)}</span>
              {open && <span className={`block text-xs ${task.late ? "text-red" : "text-ink-mute"}`}>{relativeDay(task.dueDate, today)}</span>}
            </>
          ) : (
            <span className="text-ink-mute">–</span>
          )}
        </Fact>
        <Fact label="Beginn">{task.startDate ? <span className="num">{formatDay(task.startDate)}</span> : <span className="text-ink-mute">–</span>}</Fact>
        <Fact label="Aufwand">
          <span className={`num ${over ? "font-semibold text-red" : ""}`}>
            {hm(task.time.count > 0 ? task.bookedMinutes : null)} / {hm(task.estimateMinutes)} Std.
          </span>
          <span className="block text-xs text-ink-mute">gebucht / geplant</span>
        </Fact>
        <Fact label="Meilenstein">
          {task.milestone ? (
            <>
              <Link href={milestoneHref(task.milestone.id)} scroll={false} className="hover:underline">
                {task.milestone.title}
              </Link>
              <span className="num block text-xs text-ink-mute">{task.milestone.status === "DONE" ? "erreicht" : formatDay(task.milestone.plannedDate)}</span>
            </>
          ) : (
            <span className="text-ink-mute">–</span>
          )}
        </Fact>
        <Fact label="Leistung">{task.orderItem ? task.orderItem.title : <span className="text-ink-mute">–</span>}</Fact>
        <Fact label="Wiederholung">
          {task.recurrenceLabel ? (
            <>
              {task.recurrenceLabel}
              <span className="block text-xs text-ink-mute">
                {task.successor ? (
                  <Link href={taskHref(task.successor.id)} scroll={false} className="link">
                    Folgeaufgabe{task.successor.dueDate ? ` am ${formatDay(task.successor.dueDate)}` : ""}
                  </Link>
                ) : task.recurrence?.until ? (
                  <>
                    bis <span className="num">{formatDay(new Date(`${task.recurrence.until}T00:00:00.000Z`))}</span>
                  </>
                ) : (
                  "Folgeaufgabe entsteht beim Erledigen"
                )}
              </span>
            </>
          ) : (
            "einmalig"
          )}
        </Fact>
        <Fact label="Kundenportal">{task.customerVisible ? "freigegeben" : "intern"}</Fact>
      </dl>

      {task.description.trim() && (
        <section className="mt-5 border-t border-line pt-4" aria-label="Beschreibung">
          <h3 className="label mb-1.5">Beschreibung</h3>
          <p className="prose-plain text-base text-ink-soft">{task.description.trim()}</p>
        </section>
      )}

      <section className="mt-5 border-t border-line pt-4" aria-labelledby="aufgabe-checkliste">
        <div className="mb-1 flex items-baseline justify-between gap-3">
          <h3 id="aufgabe-checkliste" className="label">
            Checkliste
          </h3>
          {task.checklist.length > 0 && (
            <span className="num text-xs text-ink-mute">
              {done} von {task.checklist.length}
            </span>
          )}
        </div>
        {task.checklist.length > 0 ? (
          <ul>
            {task.checklist.map((entry) => (
              <ChecklistItem key={entry.id} taskId={task.id} entry={entry} canChange={canWork} />
            ))}
          </ul>
        ) : (
          !canWork && <p className="text-sm text-ink-mute">Keine Punkte.</p>
        )}
        {canWork && (
          <ActionForm action={addChecklistAction} resetOnSuccess errorAsToast className="mt-1.5 flex items-center gap-2">
            <input type="hidden" name="taskId" value={task.id} />
            <label className="min-w-0 flex-1">
              <span className="sr-only">Neuer Punkt der Checkliste</span>
              <input name="text" className="input input-sm" maxLength={240} placeholder="Punkt hinzufügen" autoComplete="off" />
            </label>
            <SubmitButton className="btn btn-secondary btn-sm">Hinzufügen</SubmitButton>
          </ActionForm>
        )}
      </section>

      <section className="mt-5 border-t border-line pt-4" aria-labelledby="aufgabe-abhaengig">
        <h3 id="aufgabe-abhaengig" className="label mb-1.5">
          Abhängigkeiten
        </h3>
        <p className="text-sm font-medium text-ink-soft">Braucht vorher</p>
        {task.dependsOn.length === 0 ? (
          <p className="text-sm text-ink-mute">Nichts – die Aufgabe kann unabhängig beginnen.</p>
        ) : (
          <ul className="mt-0.5">
            {task.dependsOn.map((dep) => (
              <DependencyRow key={dep.id} task={dep} href={taskHref(dep.id)}>
                {rights.manage && (
                  <ActionButton action={removeDependencyAction} fields={{ taskId: task.id, dependsOnId: dep.id }} className="btn btn-quiet btn-icon btn-sm -my-0.5 flex-none text-ink-faint hover:text-ink" ariaLabel={`Abhängigkeit entfernen: ${dep.title}`} title="Abhängigkeit entfernen">
                    <Icon name="close" size={11} />
                  </ActionButton>
                )}
              </DependencyRow>
            ))}
          </ul>
        )}
        {rights.manage && open && candidates.length > 0 && (
          <ActionForm action={addDependencyAction} resetOnSuccess errorAsToast className="mt-1.5 flex items-center gap-2">
            <input type="hidden" name="taskId" value={task.id} />
            <label className="min-w-0 flex-1">
              <span className="sr-only">Vorgänger wählen</span>
              <select name="dependsOnId" className="input input-sm" defaultValue="" required>
                <option value="" disabled>
                  Vorgänger wählen …
                </option>
                {candidates.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.title}
                    {o.status === "DONE" ? " (erledigt)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <SubmitButton className="btn btn-secondary btn-sm">Abhängig machen</SubmitButton>
          </ActionForm>
        )}
        {task.requiredBy.length > 0 && (
          <>
            <p className="mt-3 text-sm font-medium text-ink-soft">Danach folgen</p>
            <ul className="mt-0.5">
              {task.requiredBy.map((dep) => (
                <DependencyRow key={dep.id} task={dep} href={taskHref(dep.id)} />
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="mt-5 border-t border-line pt-4" aria-labelledby="aufgabe-zeit">
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <h3 id="aufgabe-zeit" className="label">
            Zeit
          </h3>
          {rights.time && (
            <Dialog trigger={<><Icon name="clock" size={12} /> Zeit buchen</>} triggerClassName="btn btn-secondary btn-sm" title="Zeit buchen" description={task.title}>
              <ActionForm action={logTaskTimeAction} resetOnSuccess>
                <input type="hidden" name="taskId" value={task.id} />
                <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
                  <Field label="Dauer in Stunden" name="minutes" required inputMode="decimal" placeholder="z. B. 1,5 oder 1:30" data-autofocus />
                  <Field label="Datum" name="date" type="date" required defaultValue={isoDay(today)} max={isoDay(today)} />
                  <TextArea label="Woran wurde gearbeitet?" name="description" required rows={2} maxLength={500} className="sm:col-span-2" />
                  <SelectField label="Art" name="kind" defaultValue="BILLABLE">
                    {Object.entries(TIME_KIND).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </SelectField>
                  <SelectField label="Tätigkeit" name="activityType" defaultValue="Allgemein">
                    {ACTIVITY_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {type}
                      </option>
                    ))}
                  </SelectField>
                </div>
                <DialogActions>
                  <SubmitButton pendingLabel="Bucht …">Zeit buchen</SubmitButton>
                </DialogActions>
              </ActionForm>
            </Dialog>
          )}
        </div>
        {task.time.count === 0 ? (
          <p className="text-sm text-ink-mute">
            Noch keine Zeit gebucht.
            {task.estimateMinutes !== null && (
              <>
                {" "}
                Geplant: <span className="num">{formatDuration(task.estimateMinutes)}</span>
              </>
            )}
          </p>
        ) : (
          <>
            <p className="text-sm text-ink-soft">
              <span className={`num font-semibold ${over ? "text-red" : "text-ink"}`}>{formatDuration(task.bookedMinutes)}</span> gebucht
              {task.estimateMinutes !== null ? (
                <>
                  {" "}
                  von <span className="num">{formatDuration(task.estimateMinutes)}</span> geplant
                  {over ? ` – ${formatDuration(task.bookedMinutes - task.estimateMinutes)} über Plan` : ""}
                </>
              ) : (
                " – kein Aufwand geplant"
              )}
            </p>
            {task.estimateMinutes !== null && task.estimateMinutes > 0 && (
              <div className="mt-1.5">
                <Meter value={task.bookedMinutes} max={task.estimateMinutes} label="Gebuchte Zeit gegenüber dem geplanten Aufwand" />
              </div>
            )}
            {task.time.entries.length > 0 && (
              <ul className="mt-2 border-y border-line">
                {task.time.entries.map((entry) => (
                  <li key={entry.id} className="grid grid-cols-[4.75rem_minmax(0,1fr)_auto] gap-x-3 border-b border-line py-1.5 text-sm last:border-b-0">
                    <span className="num text-ink-mute">{formatDay(entry.date)}</span>
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {entry.description || <span className="text-ink-mute">ohne Beschreibung</span>}
                      <span className="block text-xs text-ink-mute">
                        {entry.user.name}
                        {entry.kind !== "BILLABLE" ? ` · ${TIME_KIND[entry.kind]}` : ""}
                      </span>
                    </span>
                    <span className="num text-right">{hm(entry.minutes)}</span>
                  </li>
                ))}
              </ul>
            )}
            {task.time.hiddenCount > 0 && <p className="mt-1 text-xs text-ink-mute">und {task.time.hiddenCount} ältere Einträge</p>}
            {task.time.othersMinutes > 0 && (
              <p className="mt-1 text-xs text-ink-mute">
                Darin <span className="num">{formatDuration(task.time.othersMinutes)}</span> von anderen Personen – deren Einträge sehen Sie hier nicht einzeln.
              </p>
            )}
          </>
        )}
      </section>

      <section className="mt-5 border-t border-line pt-4 text-sm text-ink-mute" aria-label="Herkunft">
        <h3 className="label mb-1">Herkunft</h3>
        <p className="[overflow-wrap:anywhere]">
          {originHref ? (
            <Link href={originHref} scroll={origin.type !== "RECURRENCE"} className="link">
              {originText}
            </Link>
          ) : (
            originText
          )}
          {" · "}angelegt am <span className="num">{formatInstant(origin.createdAt)}</span>
          {origin.createdBy ? ` von ${origin.createdBy}` : origin.type === "MANUAL" ? "" : " (automatisch)"}
        </p>
      </section>

      {rights.manage && (open || task.deletable) && (
        <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-line pt-4">
          {open && (
            <StatusButton taskId={task.id} status="CANCELLED" className="btn btn-quiet btn-sm" confirm={`„${task.title}“ entfällt? Die Aufgabe bleibt als entfallen in der Liste und blockiert nichts mehr.`}>
              Aufgabe entfällt
            </StatusButton>
          )}
          {task.deletable && (
            <ActionButton action={deleteTaskAction} fields={{ taskId: task.id, zurueck: backQuery }} className="btn btn-danger btn-sm" confirm={`„${task.title}“ endgültig löschen? Das lässt sich nicht rückgängig machen.`}>
              <Icon name="trash" size={12} /> Aufgabe löschen
            </ActionButton>
          )}
        </div>
      )}
    </article>
  );
}

function DependencyRow({ task, href, children }: { task: { id: string; title: string; status: string; dueDate: Date | null }; href: string; children?: ReactNode }) {
  const status = TASK_STATUS[task.status];
  return (
    <li className="flex items-start gap-2 border-b border-line py-1.5 last:border-b-0">
      <div className="min-w-0 flex-1">
        <Link href={href} scroll={false} className={`[overflow-wrap:anywhere] hover:underline ${task.status === "DONE" || task.status === "CANCELLED" ? "text-ink-mute" : "text-ink"}`}>
          {task.title}
        </Link>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-ink-mute">
          <State tone={status.tone} className="!text-xs">
            {status.label}
          </State>
          {task.dueDate && task.status !== "DONE" && task.status !== "CANCELLED" && <span className="num">fällig {formatDay(task.dueDate)}</span>}
        </span>
      </div>
      {children}
    </li>
  );
}
