import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Section, State } from "@/components/ui/page";
import { formatDay, relativeDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { ACCESS_KIND, ACCESS_STATUS } from "@/lib/labels";
import { checkAccessAction, createAccessAction, deleteAccessAction, updateAccessAction } from "../actions";
import { accessNeedsAttention, loadCompanyAccess, loadCompanyContacts, loadCompanyFile } from "../data";

export const metadata: Metadata = { title: "Zugänge" };

const COLUMNS = "lg:grid-cols-[minmax(0,5fr)_minmax(0,3fr)_minmax(0,3fr)_10.5rem_8rem_9.5rem]";

export default async function CompanyAccessPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { company, perms, orders, openOrders, today } = await loadCompanyFile(id);
  const [grants, contacts] = await Promise.all([loadCompanyAccess(id), loadCompanyContacts(id)]);
  const editable = (perms.manage || perms.orders) && !company.archivedAt;
  const activeContacts = contacts.filter((c) => !c.archivedAt);
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const checkers = await db.user.findMany({ where: { id: { in: [...new Set(grants.map((g) => g.lastCheckedById).filter((v): v is string => !!v))] } }, select: { id: true, name: true } });
  const checkerName = new Map(checkers.map((u) => [u.id, u.name]));
  const sorted = [...grants].sort((a, b) => Number(accessNeedsAttention(b)) - Number(accessNeedsAttention(a)));

  const contactOptions = (
    <>
      <option value="">Nicht festgelegt</option>
      {activeContacts.map((contact) => (
        <option key={contact.id} value={contact.id}>
          {contact.name}
          {contact.position ? ` – ${contact.position}` : ""}
        </option>
      ))}
    </>
  );

  const add = editable && (
    <Dialog trigger={<><Icon name="plus" size={13} /> Zugang erfassen</>} triggerClassName="btn btn-primary btn-sm" title="Zugang erfassen" description="Für Konten, die kein Arbeitsablauf von sich aus anfordert – zum Beispiel ein zweites Werbekonto." wide>
      <ActionForm action={createAccessAction} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="companyId" value={company.id} />
        <SelectField label="Art" name="kind" defaultValue="OTHER" data-autofocus>
          {Object.entries(ACCESS_KIND).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </SelectField>
        <Field label="Bezeichnung" name="label" required maxLength={160} placeholder="z. B. Google-Ads-Konto Filiale Bonn" />
        <Field label="Eigentümer des Kontos" name="ownerLabel" maxLength={160} placeholder="z. B. der Kunde selbst, frühere Agentur" hint="Das Konto sollte dem Kunden gehören." />
        <SelectField label="Zuständig beim Kunden" name="responsibleContactId" defaultValue="">
          {contactOptions}
        </SelectField>
        <Field label="Kennung" name="externalId" maxLength={120} placeholder="z. B. Kontonummer oder Property-ID" hint="Kein Passwort." autoComplete="off" />
        <SelectField label="Gehört zum Auftrag" name="orderId" defaultValue="">
          <option value="">Kein bestimmter Auftrag</option>
          {openOrders.map((order) => (
            <option key={order.id} value={order.id}>
              {order.number} {order.title}
            </option>
          ))}
        </SelectField>
        <TextArea label="Notiz" name="notes" rows={2} maxLength={2000} className="sm:col-span-2" hint="Zum Beispiel, wer die Einladung verschickt. Keine Passwörter." />
        <div className="sm:col-span-2">
          <DialogActions>
            <SubmitButton pendingLabel="Erfasst …">Zugang erfassen</SubmitButton>
          </DialogActions>
        </div>
      </ActionForm>
    </Dialog>
  );

  return (
    <Section
      title="Zugänge"
      description="Werbekonten, Domain, Hosting und Analysewerkzeuge: wem das Konto gehört, wer beim Kunden zuständig ist und ob die Agentur hineinkommt."
      actions={grants.length > 0 ? add : undefined}
    >
      <p className="mb-5 flex max-w-3xl items-start gap-2 text-sm text-ink-soft">
        <Icon name="lock" size={14} className="mt-0.5 flex-none text-ink-mute" />
        <span>Die Agentur erhält Zugriff über eine Einladung aus dem Konto des Kunden. Passwörter werden hier weder abgefragt noch gespeichert.</span>
      </p>

      {grants.length === 0 ? (
        <EmptyState icon="key" title="Noch kein Zugang erfasst" action={add || undefined}>
          Zugänge entstehen mit dem Auftrag: Jede Leistung bringt mit, welche Konten sie braucht. Fehlt ein Zugang, hält er nur die Arbeit auf, die davon abhängt.
        </EmptyState>
      ) : (
        <>
          <div className={`hidden gap-x-5 border-b border-line-strong pb-1.5 lg:grid ${COLUMNS}`}>
            <span className="label">Zugang</span>
            <span className="label">Eigentümer</span>
            <span className="label">Zuständig beim Kunden</span>
            <span className="label">Stand</span>
            <span className="label">Zuletzt geprüft</span>
            <span />
          </div>
          <ul>
            {sorted.map((grant) => {
              const state = ACCESS_STATUS[grant.status];
              const order = grant.orderId ? orderById.get(grant.orderId) : undefined;
              const checkedDay = grant.lastCheckedAt ? toDay(grant.lastCheckedAt) : null;
              const responsible = grant.responsibleContact;
              const holds = grant._count.blockers > 0 && grant.status !== "ACTIVE";
              return (
                <li key={grant.id} id={`zugang-${grant.id}`} className={`grid gap-x-5 gap-y-2 border-b border-line py-3 lg:items-start ${COLUMNS}`}>
                  <div className="min-w-0">
                    <p className="label">{ACCESS_KIND[grant.kind] ?? grant.kind}</p>
                    <p className="mt-0.5 font-semibold text-ink [overflow-wrap:anywhere]">{grant.label}</p>
                    <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                      {grant.externalId && <span className="num">Kennung {grant.externalId}</span>}
                      {grant.externalId && order && " · "}
                      {order && (
                        <Link href={`/auftraege/${order.id}/material`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                          <span className="num">{order.number}</span>
                        </Link>
                      )}
                      {!grant.required && <>{(grant.externalId || order) && " · "}nicht zwingend</>}
                    </p>
                    {grant.notes && <p className="prose-plain mt-1 text-sm text-ink-soft">{grant.notes}</p>}
                  </div>
                  <div className="min-w-0 text-sm">
                    <p className="label lg:hidden">Eigentümer</p>
                    <p className={`[overflow-wrap:anywhere] ${grant.ownerLabel ? "text-ink" : "text-ink-mute"}`}>{grant.ownerLabel ?? "Nicht geklärt"}</p>
                  </div>
                  <div className="min-w-0 text-sm">
                    <p className="label lg:hidden">Zuständig beim Kunden</p>
                    <p className={`[overflow-wrap:anywhere] ${responsible ? "text-ink" : "text-ink-mute"}`}>
                      {responsible ? `${responsible.firstName} ${responsible.lastName}` : "Nicht festgelegt"}
                      {responsible?.archivedAt && <span className="text-ink-mute"> (archiviert)</span>}
                    </p>
                  </div>
                  <div className="min-w-0 text-sm">
                    <State tone={state.tone}>{state.label}</State>
                    {grant.requestedAt && (grant.status === "REQUESTED" || grant.status === "INVITED") && <p className="num text-ink-mute">angefragt {relativeDay(toDay(grant.requestedAt), today, "since")}</p>}
                    {holds && <p className="text-amber">hält Aufgaben auf</p>}
                  </div>
                  <div className="min-w-0 text-sm">
                    <p className="label lg:hidden">Zuletzt geprüft</p>
                    {checkedDay ? (
                      <>
                        <p className="num text-ink">{formatDay(checkedDay)}</p>
                        {grant.lastCheckedById && checkerName.get(grant.lastCheckedById) && <p className="text-ink-mute [overflow-wrap:anywhere]">{checkerName.get(grant.lastCheckedById)}</p>}
                      </>
                    ) : (
                      <p className="text-ink-mute">Noch nie</p>
                    )}
                  </div>
                  <div className="-ml-2 flex flex-wrap items-center gap-1 lg:ml-0 lg:justify-end">
                    {editable && (
                      <>
                        <Dialog trigger="Ändern" triggerClassName="btn btn-quiet btn-sm" triggerLabel={`Zugang ${grant.label} ändern`} title={grant.label} description={ACCESS_KIND[grant.kind] ?? undefined} wide>
                          <ActionForm action={updateAccessAction} className="grid gap-4 sm:grid-cols-2">
                            <input type="hidden" name="companyId" value={company.id} />
                            <input type="hidden" name="accessGrantId" value={grant.id} />
                            <SelectField label="Stand" name="status" defaultValue={grant.status} data-autofocus>
                              {Object.entries(ACCESS_STATUS).map(([value, entry]) => (
                                <option key={value} value={value}>
                                  {entry.label}
                                </option>
                              ))}
                            </SelectField>
                            <SelectField label="Zuständig beim Kunden" name="responsibleContactId" defaultValue={responsible && !responsible.archivedAt ? responsible.id : ""}>
                              {contactOptions}
                            </SelectField>
                            <Field label="Eigentümer des Kontos" name="ownerLabel" defaultValue={grant.ownerLabel ?? ""} maxLength={160} hint="Auf wen läuft das Konto? Es sollte dem Kunden gehören." />
                            <Field label="Kennung" name="externalId" defaultValue={grant.externalId ?? ""} maxLength={120} hint="Kontonummer oder Property-ID – kein Passwort." autoComplete="off" />
                            <TextArea label="Notiz" name="notes" defaultValue={grant.notes ?? ""} rows={2} maxLength={2000} className="sm:col-span-2" hint="Keine Passwörter." />
                            <CheckField name="checked" label="Heute geprüft" hint="Bei „Zugriff besteht“ und „Zugriff gestört“ wird das Prüfdatum immer gesetzt." className="sm:col-span-2" />
                            <div className="sm:col-span-2">
                              <DialogActions>
                                <SubmitButton pendingLabel="Speichert …">Zugang speichern</SubmitButton>
                              </DialogActions>
                            </div>
                          </ActionForm>
                          {grant._count.blockers === 0 && (
                            <div className="mt-4 border-t border-line pt-3">
                              <ActionButton action={deleteAccessAction} fields={{ companyId: company.id, accessGrantId: grant.id }} className="btn btn-quiet btn-sm" confirm={`Zugang „${grant.label}“ entfernen?`}>
                                <Icon name="trash" size={12} /> Zugang entfernen
                              </ActionButton>
                            </div>
                          )}
                        </Dialog>
                        {grant.status === "ACTIVE" && (
                          <ActionButton action={checkAccessAction} fields={{ companyId: company.id, accessGrantId: grant.id }} className="btn btn-quiet btn-sm" title="Vermerkt, dass der Zugriff heute funktioniert hat.">
                            <Icon name="check" size={12} /> Geprüft
                          </ActionButton>
                        )}
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Section>
  );
}
