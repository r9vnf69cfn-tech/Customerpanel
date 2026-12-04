import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FileThumb } from "@/components/ui/file-chip";
import { FileInput } from "@/components/ui/file-input";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Section, State } from "@/components/ui/page";
import { formatDay, isoDay, relativeDay, toDay } from "@/lib/dates";
import { formatFileSize, plural } from "@/lib/format";
import { MATERIAL_STATUS } from "@/lib/labels";
import { addMaterialAction, checkMaterialAction, materialUnavailableAction, remindMaterialAction, updateMaterialAction, uploadMaterialAction } from "./actions";
import { AskDialog, type AskOptions } from "./ask-dialog";
import type { MaterialPageData } from "./data";

type Material = MaterialPageData["materials"][number];

const OPEN = ["REQUESTED", "REPLACEMENT_REQUESTED", "UNSUITABLE"];

/** Hervorhebung des Eintrags, auf den die Adresse zeigt – für alle Listen dieses Reiters gleich. */
export const TARGET_ROW = "scroll-mt-28 border-b border-l-[3px] border-line py-4 pl-3 pr-1 last:border-b-0 data-[hash-target]:bg-cobalt-wash/50 data-[hash-target]:outline data-[hash-target]:outline-1 data-[hash-target]:-outline-offset-1 data-[hash-target]:outline-cobalt-line";

export interface ContactOption {
  id: string;
  name: string;
  role: string | null;
  portal: boolean;
  material: boolean;
}

function ContactSelect({ contacts, defaultValue, currentName }: { contacts: ContactOption[]; defaultValue?: string | null; currentName?: string | null }) {
  return (
    <SelectField label="Zuständig beim Kunden" name="responsibleContactId" defaultValue={defaultValue ?? ""}>
      <option value="">Niemand festgelegt</option>
      {defaultValue && !contacts.some((c) => c.id === defaultValue) && <option value={defaultValue}>{currentName ?? "Bisheriger Kontakt"} (nicht am Auftrag beteiligt)</option>}
      {contacts.map((c) => (
        <option key={c.id} value={c.id}>
          {c.name}
          {c.role ? ` – ${c.role}` : ""}
        </option>
      ))}
    </SelectField>
  );
}

function MaterialRow({ m, data, contacts, ask, canEdit, today }: { m: Material; data: MaterialPageData; contacts: ContactOption[]; ask: AskOptions; canEdit: boolean; today: Date }) {
  const status = MATERIAL_STATUS[m.status];
  const held = data.held.get(`MATERIAL:${m.id}`) ?? [];
  const waitingOnUs = m.status === "RECEIVED";
  const waitingOnClient = OPEN.includes(m.status);
  const done = m.status === "CHECKED" || m.status === "NOT_AVAILABLE";
  const overdue = waitingOnClient && !!m.neededBy && m.neededBy < today;
  const responsible = m.responsibleContactId ? (data.contactName.get(m.responsibleContactId) ?? null) : null;
  const checkedBy = m.checkedById ? (data.userName.get(m.checkedById) ?? null) : null;
  const openQueries = data.queries.filter((q) => q.materialRequestId === m.id && q.status === "OPEN");
  const purpose = m.milestone ? `Meilenstein „${m.milestone.title}“${m.milestone.plannedDate ? ` am ${formatDay(m.milestone.plannedDate)}` : ""}` : (m.orderItem?.title ?? null);
  const noteLabel = m.status === "CHECKED" ? "Prüfvermerk" : m.status === "NOT_AVAILABLE" ? "Begründung" : m.status === "RECEIVED" ? "Vermerk zur Lieferung" : "Grund, den der Kunde sieht";
  const hidden = (
    <>
      <input type="hidden" name="orderId" value={m.orderId} />
      <input type="hidden" name="materialRequestId" value={m.id} />
    </>
  );

  return (
    <li id={`material-${m.id}`} className={`${TARGET_ROW} ${waitingOnUs ? "border-l-cobalt" : waitingOnClient ? "border-l-amber-mark" : "border-l-transparent"}`}>
      <div className="grid gap-x-6 gap-y-3 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0">
          <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className={`text-md [overflow-wrap:anywhere] ${done ? "text-ink-soft" : "font-medium text-ink"}`}>{m.title}</span>
            <State tone={status.tone}>{status.label}</State>
            {!m.required && <span className="text-xs text-ink-mute">optional</span>}
          </p>
          {m.description && <p className="prose-plain mt-0.5 text-sm text-ink-soft">{m.description}</p>}
          <p className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-sm text-ink-mute">
            {m.neededBy && (
              <span className={overdue ? "font-medium text-red" : undefined}>
                Benötigt bis <span className="num">{formatDay(m.neededBy)}</span>
                {waitingOnClient ? ` (${relativeDay(m.neededBy, today)})` : ""}
              </span>
            )}
            {purpose && <span className="[overflow-wrap:anywhere]">Für: {purpose}</span>}
            <span>Zuständig: {responsible ?? "niemand festgelegt"}</span>
            {m.status === "RECEIVED" && m.receivedAt && (
              <span>
                Eingegangen am <span className="num">{formatDay(toDay(m.receivedAt))}</span>
              </span>
            )}
            {waitingOnClient && m.lastRemindedAt && (
              <span>
                Zuletzt erinnert am <span className="num">{formatDay(toDay(m.lastRemindedAt))}</span>
              </span>
            )}
          </p>
          {held.length > 0 && <p className="mt-1 text-sm text-amber [overflow-wrap:anywhere]">Hält auf: {held.join(", ")}</p>}
          {m.statusNote && (
            <div className="mt-2 border-l-2 border-line-strong pl-3 text-sm">
              <p className="label">{noteLabel}</p>
              <p className="prose-plain mt-0.5 text-ink-soft">{m.statusNote}</p>
              {m.checkedAt && m.status !== "RECEIVED" && m.status !== "REQUESTED" && (
                <p className="mt-0.5 text-xs text-ink-mute">
                  {checkedBy ?? "Agentur"}, <span className="num">{formatDay(toDay(m.checkedAt))}</span>
                </p>
              )}
            </div>
          )}
          {!m.statusNote && m.status === "CHECKED" && m.checkedAt && (
            <p className="mt-1 text-xs text-ink-mute">
              Geprüft von {checkedBy ?? "der Agentur"} am <span className="num">{formatDay(toDay(m.checkedAt))}</span>
            </p>
          )}
          {m.files.length > 0 ? (
            <ul className="mt-2.5 flex flex-wrap gap-2" aria-label={`Dateien zu ${m.title}`}>
              {m.files.map((file) => {
                const before = !!m.checkedAt && file.createdAt < m.checkedAt;
                const rejected = before && (m.status === "REPLACEMENT_REQUESTED" || m.status === "UNSUITABLE" || m.status === "RECEIVED");
                const fresh = !!m.checkedAt && !before && m.status === "RECEIVED";
                return (
                  <li key={file.id} className={`flex max-w-full items-center gap-2.5 rounded-sm border border-line bg-white p-1 pr-3 ${rejected ? "opacity-70" : ""}`}>
                    <FileThumb file={file} size={40} />
                    <div className="min-w-0">
                      <a href={`/api/dateien/${file.id}`} target="_blank" rel="noopener" className="block max-w-[15rem] truncate text-sm text-ink hover:underline">
                        {file.originalName}
                      </a>
                      <p className="text-xs text-ink-mute">
                        <span className="num">{formatFileSize(file.sizeBytes)}</span>
                        {file.uploaderLabel ? ` · ${file.uploaderLabel}` : ""} · <span className="num">{formatDay(toDay(file.createdAt))}</span>
                        {rejected && " · beanstandet"}
                        {fresh && <span className="font-medium text-cobalt-deep"> · neu</span>}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            waitingOnClient && <p className="mt-2 text-sm text-ink-mute">Noch keine Datei eingegangen.</p>
          )}
          {openQueries.length > 0 && (
            <p className="mt-2 text-sm text-ink-soft">
              {openQueries.map((q) => (
                <a key={q.id} href={`#rueckfrage-${q.id}`} className="link mr-3 inline-flex items-center gap-1">
                  <Icon name="message" size={12} /> Rückfrage offen: {q.subject}
                </a>
              ))}
            </p>
          )}
        </div>

        {canEdit && (
          <div className="flex flex-wrap content-start items-center gap-1.5 lg:justify-end">
            {m.status === "RECEIVED" && (
              <ActionButton action={checkMaterialAction} fields={{ orderId: m.orderId, materialRequestId: m.id, result: "CHECKED" }} className="btn btn-primary btn-sm">
                <Icon name="check" size={13} /> Als geeignet prüfen
              </ActionButton>
            )}
            {(m.status === "RECEIVED" || m.status === "CHECKED") && (
              <Dialog
                trigger={m.status === "CHECKED" ? "Doch ungeeignet – Ersatz anfordern" : "Ungeeignet – Ersatz anfordern"}
                triggerClassName={m.status === "CHECKED" ? "btn btn-quiet btn-sm" : "btn btn-secondary btn-sm"}
                title={`Ersatz anfordern: ${m.title}`}
                description={data.agency.testMode ? "Der Kunde sieht den Grund im Portal. Im Testbetrieb landet die E-Mail im Testpostfach." : "Der Kunde erhält den Grund per E-Mail und sieht ihn im Portal."}
              >
                <ActionForm action={checkMaterialAction}>
                  {hidden}
                  <input type="hidden" name="result" value="REPLACEMENT_REQUESTED" />
                  <TextArea label="Was passt nicht, und was wird stattdessen gebraucht?" name="note" required rows={4} maxLength={1000} data-autofocus hint="Konkret hilft am meisten: Format, Größe, Auflösung, fehlende Angaben." />
                  {held.length === 0 && m.status === "CHECKED" && <p className="mt-3 text-sm text-ink-mute">Was auf dieses Material gewartet hat, wartet danach wieder.</p>}
                  <DialogActions>
                    <SubmitButton pendingLabel="Wird angefordert …">Ersatz anfordern</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
            {m.status !== "CHECKED" && (
              <Dialog
                trigger={<><Icon name="upload" size={13} /> Datei hinzufügen</>}
                triggerClassName={waitingOnClient ? "btn btn-secondary btn-sm" : "btn btn-quiet btn-sm"}
                title={`Datei hinzufügen: ${m.title}`}
                description="Wenn der Kunde per E-Mail oder auf anderem Weg geliefert hat. Die Anforderung gilt danach als eingegangen und wartet auf Ihre Prüfung."
              >
                <ActionForm action={uploadMaterialAction} className="space-y-4">
                  {hidden}
                  <FileInput name="fileIds" label="Dateien" multiple required orderId={m.orderId} category="MATERIAL" hint="Bilder, PDF, Office-Dateien, Videos – bis 50 MB je Datei." />
                  <TextArea label="Vermerk" name="note" rows={2} maxLength={500} hint="Zum Beispiel: per E-Mail von Frau Hofstetter am 3. Dezember." />
                  <DialogActions>
                    <SubmitButton pendingLabel="Wird abgelegt …">Zur Anforderung legen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
            {waitingOnClient && m.files.length > 0 && (
              <ActionButton action={checkMaterialAction} fields={{ orderId: m.orderId, materialRequestId: m.id, result: "CHECKED" }} className="btn btn-quiet btn-sm" confirm={`„${m.title}“ trotz der Beanstandung als geeignet prüfen? Der Ersatz wird dann nicht mehr erwartet.`}>
                Doch als geeignet prüfen
              </ActionButton>
            )}
            {(waitingOnClient || m.status === "RECEIVED") && (
              <Dialog trigger="Liegt nicht vor" triggerClassName="btn btn-quiet btn-sm" title={`Liegt nicht vor: ${m.title}`} description="Das Material gibt es nicht und es kommt auch nicht mehr. Aufgaben und Meilensteine, die darauf gewartet haben, laufen weiter.">
                <ActionForm action={materialUnavailableAction}>
                  {hidden}
                  <TextArea label="Begründung" name="note" required rows={3} maxLength={500} data-autofocus hint="Der Kunde sieht diese Begründung im Portal." />
                  <DialogActions>
                    <SubmitButton pendingLabel="Speichert …">Als „liegt nicht vor“ festhalten</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
            {!done && <AskDialog options={ask} trigger={<><Icon name="message" size={13} /> Rückfrage</>} title={`Rückfrage zu: ${m.title}`} subject={m.title} defaultRef={`m:${m.id}`} defaultTo={m.responsibleContactId && contacts.some((c) => c.id === m.responsibleContactId && c.portal) ? `k:${m.responsibleContactId}` : undefined} />}
            {!done && (
              <Dialog trigger={<Icon name="edit" size={13} />} triggerLabel={`Anforderung „${m.title}“ bearbeiten`} triggerClassName="btn btn-quiet btn-sm btn-icon" title="Anforderung bearbeiten">
                <ActionForm action={updateMaterialAction} className="grid gap-4 sm:grid-cols-2">
                  {hidden}
                  <Field label="Was wird gebraucht?" name="title" required maxLength={160} defaultValue={m.title} className="sm:col-span-2" data-autofocus />
                  <TextArea label="Hinweis für den Kunden" name="description" rows={3} maxLength={1000} defaultValue={m.description} className="sm:col-span-2" />
                  <Field label="Benötigt bis" name="neededBy" type="date" defaultValue={isoDay(m.neededBy)} />
                  <ContactSelect contacts={contacts} defaultValue={m.responsibleContactId} currentName={responsible} />
                  <div className="sm:col-span-2">
                    <DialogActions>
                      <SubmitButton pendingLabel="Speichert …">Anforderung speichern</SubmitButton>
                    </DialogActions>
                  </div>
                </ActionForm>
              </Dialog>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

function Group({ title, mark, children, count }: { title: string; mark: "agency" | "client" | "done"; children: React.ReactNode; count: number }) {
  if (count === 0) return null;
  return (
    <div>
      <h3 className="label flex items-center gap-2 border-b border-line-strong pb-1.5">
        {mark !== "done" && <span className={`inline-block h-[7px] w-[7px] ${mark === "agency" ? "bg-cobalt" : "bg-amber-mark"}`} aria-hidden="true" />}
        {title}
        <span className="num font-normal text-ink-faint">{count}</span>
      </h3>
      <ul>{children}</ul>
    </div>
  );
}

export function MaterialSection({
  orderId,
  data,
  contacts,
  ask,
  milestones,
  canEdit,
  today,
}: {
  orderId: string;
  data: MaterialPageData;
  contacts: ContactOption[];
  ask: AskOptions;
  milestones: { id: string; title: string; plannedDate: Date | null }[];
  canEdit: boolean;
  today: Date;
}) {
  const byUrgency = (a: Material, b: Material) => (a.neededBy?.getTime() ?? Infinity) - (b.neededBy?.getTime() ?? Infinity) || a.sortOrder - b.sortOrder;
  const toCheck = data.materials.filter((m) => m.status === "RECEIVED").sort(byUrgency);
  const open = data.materials.filter((m) => OPEN.includes(m.status)).sort(byUrgency);
  const done = data.materials.filter((m) => m.status === "CHECKED" || m.status === "NOT_AVAILABLE");
  const recipients = contacts.filter((c) => c.portal && c.material);
  const lastReminded = open.reduce<Date | null>((max, m) => (m.lastRemindedAt && (!max || m.lastRemindedAt > max) ? m.lastRemindedAt : max), null);
  const parts: string[] = [];
  if (toCheck.length > 0) parts.push(`${plural(toCheck.length, "Lieferung wartet", "Lieferungen warten")} auf Ihre Prüfung`);
  if (open.length > 0) parts.push(`${plural(open.length, "Punkt liegt", "Punkte liegen")} beim Kunden`);
  const description = data.materials.length === 0 ? undefined : parts.length > 0 ? `${parts.join(", ")}.` : "Alles Angeforderte ist geprüft oder liegt nicht vor.";
  const row = (m: Material) => <MaterialRow key={m.id} m={m} data={data} contacts={contacts} ask={ask} canEdit={canEdit} today={today} />;

  const actions = canEdit ? (
    <>
      {open.length > 0 && (
        <Dialog trigger={<><Icon name="bell" size={13} /> An offene Punkte erinnern</>} triggerClassName="btn btn-secondary btn-sm" title="An offene Punkte erinnern" description="Eine Nachricht je Kontakt, die alles nennt, was noch offen ist. Höchstens eine Erinnerung am Tag.">
          <ActionForm action={remindMaterialAction}>
            <input type="hidden" name="orderId" value={orderId} />
            <p className="label">In der Nachricht steht</p>
            <ul className="mt-1.5 border-y border-line">
              {open.map((m) => (
                <li key={m.id} className="border-b border-line py-1.5 text-base last:border-b-0">
                  <span className="text-ink [overflow-wrap:anywhere]">{m.title}</span>
                  {m.neededBy && <span className="num text-sm text-ink-mute"> · benötigt bis {formatDay(m.neededBy)}</span>}
                  {m.status !== "REQUESTED" && m.statusNote && <span className="block text-sm text-ink-mute [overflow-wrap:anywhere]">{m.statusNote}</span>}
                </li>
              ))}
            </ul>
            <p className="mt-3 text-sm text-ink-soft">
              {recipients.length > 0 ? <>Geht an: {recipients.map((c) => c.name).join(", ")}.</> : "Kein Kontakt mit Portalzugang und E-Mail-Adresse darf für diesen Auftrag Material liefern."}
              {lastReminded && (
                <>
                  {" "}
                  Zuletzt erinnert am <span className="num">{formatDay(toDay(lastReminded))}</span>.
                </>
              )}
            </p>
            {data.agency.testMode && <p className="mt-1 text-sm text-ink-mute">Testbetrieb: Die Nachricht wird im Testpostfach abgelegt und nicht versendet.</p>}
            {data.remindedToday && (
              <p className="notice notice-info mt-3">
                <Icon name="info" className="mt-0.5 flex-none" />
                <span>Heute wurde bereits erinnert. Eine zweite Nachricht geht heute nicht hinaus.</span>
              </p>
            )}
            <DialogActions>
              <SubmitButton pendingLabel="Wird gesendet …" disabled={recipients.length === 0 || data.remindedToday}>
                Erinnerung senden
              </SubmitButton>
            </DialogActions>
          </ActionForm>
        </Dialog>
      )}
      <Dialog trigger={<><Icon name="plus" size={12} /> Material anfordern</>} triggerClassName="btn btn-secondary btn-sm" title="Material anfordern" description="Der Kunde sieht die Anforderung im Portal und kann dort hochladen." wide>
        <ActionForm action={addMaterialAction} className="grid gap-4 sm:grid-cols-2" resetOnSuccess>
          <input type="hidden" name="orderId" value={orderId} />
          <Field label="Was wird gebraucht?" name="title" required maxLength={160} className="sm:col-span-2" data-autofocus placeholder="z. B. Fotos vom neuen Firmensitz" />
          <TextArea label="Hinweis für den Kunden" name="description" rows={3} maxLength={1000} className="sm:col-span-2" hint="Format, Umfang, wofür es verwendet wird." />
          <Field label="Benötigt bis" name="neededBy" type="date" />
          <ContactSelect contacts={contacts} />
          <SelectField label="Wofür wird es gebraucht?" name="purpose" defaultValue="" className="sm:col-span-2" hint="Solange das Material fehlt, gilt der Meilenstein als gefährdet oder die Aufgabe als blockiert.">
            <option value="">Nichts Bestimmtes</option>
            {milestones.length > 0 && (
              <optgroup label="Meilenstein">
                {milestones.map((ms) => (
                  <option key={ms.id} value={`m:${ms.id}`}>
                    {ms.title}
                    {ms.plannedDate ? ` (${formatDay(ms.plannedDate)})` : ""}
                  </option>
                ))}
              </optgroup>
            )}
            {data.tasks.length > 0 && (
              <optgroup label="Aufgabe">
                {data.tasks.map((t) => (
                  <option key={t.id} value={`t:${t.id}`}>
                    {t.title}
                  </option>
                ))}
              </optgroup>
            )}
          </SelectField>
          <CheckField name="required" defaultChecked label="Pflicht" hint="Ohne dieses Material geht es am gewählten Meilenstein nicht weiter." className="sm:col-span-2" />
          <div className="sm:col-span-2">
            <DialogActions>
              <SubmitButton pendingLabel="Wird angefordert …">Material anfordern</SubmitButton>
            </DialogActions>
          </div>
        </ActionForm>
      </Dialog>
    </>
  ) : undefined;

  return (
    <Section
      id="material"
      className="scroll-mt-28"
      title="Material"
      description={description}
      actions={actions}
    >
      {data.materials.length === 0 ? (
        <EmptyState icon="folder" title="Für diesen Auftrag ist noch kein Material angefordert.">
          Fordern Sie an, was der Kunde liefern soll – mit Frist und dem Meilenstein, für den es gebraucht wird.
        </EmptyState>
      ) : (
        <div className="space-y-6">
          <Group title="Eingegangen – von uns zu prüfen" mark="agency" count={toCheck.length}>
            {toCheck.map(row)}
          </Group>
          <Group title="Offen beim Kunden" mark="client" count={open.length}>
            {open.map(row)}
          </Group>
          <Group title="Erledigt" mark="done" count={done.length}>
            {done.map(row)}
          </Group>
        </div>
      )}
    </Section>
  );
}
