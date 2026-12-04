import type { Metadata } from "next";
import Link from "next/link";
import { forbidden } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Section, State, type Tone } from "@/components/ui/page";
import { Avatar } from "@/components/ui/person";
import { formatDay, formatInstant, toDay } from "@/lib/dates";
import { ORDER_STATUS } from "@/lib/labels";
import {
  archiveContactAction,
  createContactAction,
  inviteContactAction,
  previewPortalAction,
  removeOrderContactAction,
  resendInvitationAction,
  restoreContactAction,
  revokeInvitationAction,
  setOrderContactAction,
  setPortalAccessAction,
  updateContactAction,
} from "../actions";
import { loadCompanyContacts, loadCompanyFile, type CompanyContact } from "../data";
import { ContactFields, DEFAULT_RIGHTS, RIGHTS, RightsFields } from "./parts";

export const metadata: Metadata = { title: "Kontakte" };

const ACCESS_STATE: Record<CompanyContact["access"]["state"], { label: string; tone: Tone }> = {
  ACTIVE: { label: "Zugang besteht", tone: "ok" },
  LOCKED: { label: "Zugang gesperrt", tone: "bad" },
  INVITED: { label: "Eingeladen", tone: "warn" },
  EXPIRED: { label: "Einladung abgelaufen", tone: "bad" },
  NONE: { label: "Kein Zugang", tone: "open" },
};

export default async function CompanyContactsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { company, perms, orders, openOrders } = await loadCompanyFile(id);
  // Kontakte, Portalzugänge und Befugnisse gehören zur ganzen Akte.
  if (!perms.full) forbidden();
  const contacts = await loadCompanyContacts(id);
  const active = contacts.filter((c) => !c.archivedAt);
  const archived = contacts.filter((c) => c.archivedAt);
  const editable = perms.manage && !company.archivedAt;
  const visibleOrders = orders.filter((o) => o.status !== "CANCELLED");
  const earlierOrders = visibleOrders.filter((o) => !openOrders.some((open) => open.id === o.id));
  const orderLabel = new Map(orders.map((o) => [o.id, o.number]));

  const hidden = (fields: Record<string, string>) => Object.entries(fields).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />);

  const matrix = (order: (typeof orders)[number], warn: boolean) => {
    const rows = active.map((contact) => ({ contact, link: contact.orderContacts.find((oc) => oc.orderId === order.id) })).filter((row) => row.link);
    const unassigned = active.filter((contact) => !contact.orderContacts.some((oc) => oc.orderId === order.id));
    const withPortal = rows.filter((row) => row.link!.portalAccess);
    const missing = warn
      ? [
          withPortal.some((row) => row.link!.canProvideMaterial) ? null : "liefert Material",
          withPortal.some((row) => row.link!.canApprove) ? null : "gibt Ergebnisse frei",
          withPortal.some((row) => row.link!.canApproveBudget) ? null : "gibt Budget frei",
          rows.some((row) => row.link!.receivesInvoices) ? null : "erhält Rechnungen",
        ].filter((entry): entry is string => !!entry)
      : [];
    const state = ORDER_STATUS[order.status];
    return (
      <div key={order.id} className="min-w-0">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line-strong pb-1.5">
          <p className="min-w-0 [overflow-wrap:anywhere]">
            <Link href={`/auftraege/${order.id}`} className="font-semibold text-ink underline decoration-line-strong underline-offset-[3px] hover:decoration-ink">
              <span className="num">{order.number}</span> {order.title}
            </Link>
            {order.status !== "ACTIVE" && <span className="ml-2 text-sm text-ink-mute">{state.label}</span>}
          </p>
          {editable && unassigned.length > 0 && (
            <Dialog trigger={<><Icon name="plus" size={12} /> Kontakt zuordnen</>} triggerClassName="btn btn-quiet btn-sm" title="Kontakt dem Auftrag zuordnen" description={`${order.number} ${order.title}`}>
              <ActionForm action={setOrderContactAction} className="space-y-4">
                {hidden({ companyId: company.id, orderId: order.id })}
                <SelectField label="Ansprechpartner" name="contactId" required defaultValue={unassigned[0].id} data-autofocus>
                  {unassigned.map((contact) => (
                    <option key={contact.id} value={contact.id}>
                      {contact.name}
                      {contact.position ? ` – ${contact.position}` : ""}
                    </option>
                  ))}
                </SelectField>
                <RightsFields rights={DEFAULT_RIGHTS} />
                <DialogActions>
                  <SubmitButton pendingLabel="Ordnet zu …">Kontakt zuordnen</SubmitButton>
                </DialogActions>
              </ActionForm>
            </Dialog>
          )}
        </div>

        {rows.length === 0 ? (
          <p className="py-3 text-sm text-ink-mute">Diesem Auftrag ist noch kein Kontakt zugeordnet – im Portal sieht ihn niemand.</p>
        ) : (
          <>
            <div className="hidden grid-cols-[minmax(0,1fr)_repeat(6,4.75rem)_5.5rem] items-end gap-x-2 border-b border-line py-1.5 md:grid" aria-hidden="true">
              <span className="label">Kontakt</span>
              {RIGHTS.map((right) => (
                <span key={right.key} className="label text-center">
                  {right.label}
                </span>
              ))}
              <span />
            </div>
            <ul>
              {rows.map(({ contact, link }) => {
                const granted = RIGHTS.filter((right) => link![right.key]);
                return (
                  <li key={contact.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b border-line py-2.5 md:grid-cols-[minmax(0,1fr)_repeat(6,4.75rem)_5.5rem]">
                    <div className="min-w-0">
                      <p className="text-base text-ink [overflow-wrap:anywhere]">{contact.name}</p>
                      {(link!.roleLabel || contact.position) && <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{link!.roleLabel ?? contact.position}</p>}
                      <p className="mt-0.5 text-sm text-ink-soft md:hidden">{granted.length > 0 ? granted.map((right) => right.long).join(" · ") : "Keine Befugnis"}</p>
                    </div>
                    {RIGHTS.map((right) => (
                      <span key={right.key} className="hidden justify-center md:flex" title={`${right.long}: ${link![right.key] ? "ja" : "nein"}`}>
                        {link![right.key] ? <Icon name="check" size={14} className="text-ink" /> : <span className="text-ink-faint">–</span>}
                        <span className="sr-only">
                          {right.long}: {link![right.key] ? "ja" : "nein"}
                        </span>
                      </span>
                    ))}
                    <div className="flex justify-end">
                      {editable && (
                        <Dialog trigger="Ändern" triggerClassName="btn btn-quiet btn-sm" triggerLabel={`Befugnisse von ${contact.name} in ${order.number} ändern`} title={`Befugnisse von ${contact.name}`} description={`${order.number} ${order.title}`}>
                          <ActionForm action={setOrderContactAction} className="space-y-4">
                            {hidden({ companyId: company.id, orderId: order.id, contactId: contact.id })}
                            <RightsFields rights={link!} />
                            <DialogActions>
                              <SubmitButton pendingLabel="Speichert …">Befugnisse speichern</SubmitButton>
                            </DialogActions>
                          </ActionForm>
                          <div className="mt-4 border-t border-line pt-3">
                            <ActionButton
                              action={removeOrderContactAction}
                              fields={{ companyId: company.id, orderId: order.id, contactId: contact.id }}
                              className="btn btn-quiet btn-sm"
                              confirm={`${contact.name} aus ${order.number} entfernen? Der Kontakt sieht den Auftrag dann nicht mehr im Portal.`}
                            >
                              <Icon name="trash" size={12} /> Zuordnung zu diesem Auftrag entfernen
                            </ActionButton>
                          </div>
                        </Dialog>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {missing.length > 0 && rows.length > 0 && (
          <p className="mt-2 text-sm text-amber">
            <span className="mr-1.5 inline-block h-[7px] w-[7px] bg-amber-mark align-middle" aria-hidden="true" />
            Noch nicht geregelt: Niemand {missing.join(", niemand ")}.
          </p>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-10">
      <Section
        title="Ansprechpartner"
        description="Wer beim Kunden wofür zuständig ist und wer sich im Kundenportal anmelden kann."
        actions={
          editable && (
            <Dialog trigger={<><Icon name="plus" size={13} /> Kontakt anlegen</>} triggerClassName="btn btn-primary btn-sm" title="Ansprechpartner anlegen" wide>
              <ActionForm action={createContactAction} className="grid gap-4 sm:grid-cols-6">
                {hidden({ companyId: company.id })}
                <ContactFields />
                <div className="sm:col-span-6">
                  <DialogActions>
                    <SubmitButton pendingLabel="Legt an …">Kontakt anlegen</SubmitButton>
                  </DialogActions>
                </div>
              </ActionForm>
            </Dialog>
          )
        }
      >
        {active.length === 0 ? (
          <EmptyState icon="users" title="Noch kein Ansprechpartner">
            {editable ? "Legen Sie den ersten Kontakt an. Danach können Sie ihn Aufträgen zuordnen und ins Kundenportal einladen." : "Für diesen Kunden ist noch niemand hinterlegt."}
          </EmptyState>
        ) : (
          <ul className="border-t border-line-strong">
            {active.map((contact) => {
              const access = contact.access;
              const state = ACCESS_STATE[access.state];
              const sees = contact.orderContacts.filter((oc) => oc.portalAccess && orderLabel.has(oc.orderId)).map((oc) => orderLabel.get(oc.orderId)!);
              const first = contact.firstName || contact.name;
              return (
                <li key={contact.id} id={`kontakt-${contact.id}`} className="grid gap-x-10 gap-y-4 border-b border-line py-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                  <div className="flex min-w-0 gap-3">
                    <Avatar name={contact.name} size={30} tone="client" />
                    <div className="min-w-0 flex-1">
                      <p className="text-md font-semibold text-ink [overflow-wrap:anywhere]">
                        {contact.salutation ? `${contact.salutation} ` : ""}
                        {contact.name}
                      </p>
                      <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{[contact.position, contact.isPrimary ? "Hauptansprechpartner" : null].filter(Boolean).join(" · ") || "Ohne Angabe zur Position"}</p>
                      <p className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">
                        {contact.email ? (
                          <a href={`mailto:${contact.email}`} className="inline-flex items-center gap-1.5 hover:text-ink">
                            <Icon name="mail" size={12} className="text-ink-faint" /> {contact.email}
                          </a>
                        ) : (
                          <span className="text-ink-mute">Keine E-Mail-Adresse</span>
                        )}
                        {contact.phone && (
                          <a href={`tel:${contact.phone.replace(/[^\d+]/g, "")}`} className="num inline-flex items-center gap-1.5 hover:text-ink">
                            <Icon name="phone" size={12} className="text-ink-faint" /> {contact.phone}
                          </a>
                        )}
                        {contact.mobile && (
                          <a href={`tel:${contact.mobile.replace(/[^\d+]/g, "")}`} className="num hover:text-ink">
                            mobil {contact.mobile}
                          </a>
                        )}
                      </p>
                      {contact.responsibilities.length > 0 && <p className="mt-1 text-sm text-ink-soft [overflow-wrap:anywhere]">Zuständig für {contact.responsibilities.join(", ")}</p>}
                      {contact.notes && <p className="prose-plain mt-1.5 border-l-2 border-line-strong pl-2.5 text-sm text-ink-mute">{contact.notes}</p>}
                      {editable && (
                        <div className="-ml-2 mt-2 flex flex-wrap items-center gap-1">
                          <Dialog trigger={<><Icon name="edit" size={12} /> Bearbeiten</>} triggerClassName="btn btn-quiet btn-sm" triggerLabel={`${contact.name} bearbeiten`} title={`${contact.name} bearbeiten`} wide>
                            <ActionForm action={updateContactAction} className="grid gap-4 sm:grid-cols-6">
                              {hidden({ companyId: company.id, contactId: contact.id })}
                              <ContactFields contact={contact} loginActive={!!contact.user?.active} />
                              <div className="sm:col-span-6">
                                <DialogActions>
                                  <SubmitButton pendingLabel="Speichert …">Kontakt speichern</SubmitButton>
                                </DialogActions>
                              </div>
                            </ActionForm>
                          </Dialog>
                          <ActionButton
                            action={archiveContactAction}
                            fields={{ companyId: company.id, contactId: contact.id }}
                            className="btn btn-quiet btn-sm"
                            ariaLabel={`${contact.name} archivieren`}
                            confirm={`${contact.name} archivieren? Der Kontakt verschwindet aus den Auswahllisten${contact.user ? ", sein Portalzugang endet sofort" : ""}. Frühere Freigaben und Nachrichten bleiben nachvollziehbar.`}
                          >
                            <Icon name="archive" size={12} /> Archivieren
                          </ActionButton>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="min-w-0 lg:border-l lg:border-line lg:pl-8">
                    <p className="label">Kundenportal</p>
                    <p className="mt-1 text-base">
                      <State tone={state.tone}>{state.label}</State>
                    </p>
                    <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
                      {access.state === "ACTIVE" && contact.user && (
                        <>
                          Eingerichtet am <span className="num">{formatDay(toDay(contact.user.createdAt))}</span>
                          {access.lastSeenAt && (
                            <>
                              , zuletzt angemeldet am <span className="num">{formatDay(toDay(access.lastSeenAt))}</span>
                            </>
                          )}
                        </>
                      )}
                      {access.state === "LOCKED" && "Anmeldung nicht möglich. Daten und frühere Freigaben bleiben erhalten."}
                      {access.state === "INVITED" && (
                        <>
                          Einladung vom <span className="num">{formatInstant(access.invitedAt)}</span>, Link gültig bis <span className="num">{formatInstant(access.expiresAt)}</span>
                        </>
                      )}
                      {access.state === "EXPIRED" && (
                        <>
                          Der Link galt bis <span className="num">{formatInstant(access.expiresAt)}</span> und wurde nicht verwendet.
                        </>
                      )}
                      {access.state === "NONE" && (contact.email ? "Noch nicht eingeladen." : "Für eine Einladung fehlt die E-Mail-Adresse.")}
                    </p>
                    <p className="mt-0.5 text-sm text-ink-mute">{sees.length > 0 ? `Sieht im Portal: ${sees.join(", ")}` : "Keinem Auftrag zugeordnet – im Portal erscheint kein Auftrag."}</p>
                    <div className="-ml-2 mt-2 flex flex-wrap items-center gap-1">
                      {editable && access.state === "NONE" && contact.email && (
                        <ActionButton action={inviteContactAction} fields={{ companyId: company.id, contactId: contact.id }} className="btn btn-secondary btn-sm ml-2">
                          <Icon name="send" size={12} /> Ins Portal einladen
                        </ActionButton>
                      )}
                      {editable && (access.state === "INVITED" || access.state === "EXPIRED") && access.invitationId && (
                        <>
                          <ActionButton action={resendInvitationAction} fields={{ companyId: company.id, invitationId: access.invitationId }} className="btn btn-secondary btn-sm ml-2">
                            <Icon name="send" size={12} /> {access.state === "EXPIRED" ? "Neu einladen" : "Einladung erneut senden"}
                          </ActionButton>
                          <ActionButton
                            action={revokeInvitationAction}
                            fields={{ companyId: company.id, invitationId: access.invitationId }}
                            className="btn btn-quiet btn-sm"
                            confirm={`Einladung an ${contact.name} widerrufen? Der Link aus der E-Mail funktioniert dann nicht mehr.`}
                          >
                            Einladung widerrufen
                          </ActionButton>
                        </>
                      )}
                      {editable && access.state === "LOCKED" && (
                        <>
                          <ActionButton action={setPortalAccessAction} fields={{ companyId: company.id, contactId: contact.id, active: "1" }} className="btn btn-secondary btn-sm ml-2">
                            <Icon name="key" size={12} /> Zugang wieder freigeben
                          </ActionButton>
                          {contact.email && access.state === "LOCKED" && !access.invitationId && (
                            <ActionButton action={inviteContactAction} fields={{ companyId: company.id, contactId: contact.id }} className="btn btn-quiet btn-sm" title="Sendet einen Link, über den der Kontakt ein neues Passwort festlegt.">
                              Neu einladen
                            </ActionButton>
                          )}
                        </>
                      )}
                      <ActionButton action={previewPortalAction} fields={{ companyId: company.id, contactId: contact.id }} className="btn btn-quiet btn-sm" title="Öffnet das Kundenportal so, wie dieser Kontakt es sieht – ohne dass Sie dort etwas ändern können.">
                        <Icon name="eye" size={12} /> Portal als {first} ansehen
                      </ActionButton>
                      {editable && access.state === "ACTIVE" && (
                        <ActionButton
                          action={setPortalAccessAction}
                          fields={{ companyId: company.id, contactId: contact.id, active: "" }}
                          className="btn btn-quiet btn-sm"
                          confirm={`Portalzugang von ${contact.name} sperren? Laufende Sitzungen enden sofort.`}
                        >
                          <Icon name="lock" size={12} /> Zugang sperren
                        </ActionButton>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      <Section title="Befugnisse je Auftrag" description="Was jeder Kontakt in einem Auftrag darf. Nicht jeder muss alles: Marketing liefert Material, die Geschäftsführung gibt Budget frei, die Buchhaltung erhält Rechnungen.">
        {visibleOrders.length === 0 ? (
          <p className="text-sm text-ink-mute">Für diesen Kunden gibt es noch keinen Auftrag. Befugnisse werden je Auftrag vergeben, sobald einer entsteht.</p>
        ) : (
          <div className="space-y-8">
            {openOrders.map((order) => matrix(order, true))}
            {earlierOrders.length > 0 && (
              <details className="group">
                <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-sm text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
                  <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
                  <span className="underline decoration-line-strong underline-offset-2">
                    {earlierOrders.length === 1 ? "1 früherer Auftrag" : `${earlierOrders.length} frühere Aufträge`}
                  </span>
                </summary>
                <div className="mt-5 space-y-8">{earlierOrders.map((order) => matrix(order, false))}</div>
              </details>
            )}
          </div>
        )}
      </Section>

      {archived.length > 0 && (
        <Section title="Archivierte Kontakte" description="Ohne Portalzugang und nicht mehr auswählbar. Ihre früheren Freigaben und Nachrichten bleiben erhalten.">
          <ul className="border-t border-line-strong">
            {archived.map((contact) => (
              <li key={contact.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-line py-2.5">
                <p className="min-w-0 text-base text-ink-soft [overflow-wrap:anywhere]">
                  {contact.name}
                  <span className="text-sm text-ink-mute">
                    {contact.position ? ` · ${contact.position}` : ""} · archiviert am <span className="num">{formatDay(toDay(contact.archivedAt!))}</span>
                  </span>
                </p>
                {editable && (
                  <ActionButton action={restoreContactAction} fields={{ companyId: company.id, contactId: contact.id }} className="btn btn-quiet btn-sm" ariaLabel={`${contact.name} wiederherstellen`}>
                    <Icon name="refresh" size={12} /> Wiederherstellen
                  </ActionButton>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}
