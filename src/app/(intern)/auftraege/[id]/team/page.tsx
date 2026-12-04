import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Section } from "@/components/ui/page";
import { Person } from "@/components/ui/person";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { ROLE_LABELS } from "@/lib/permissions";
import { loadOrderFile } from "../data";
import { removeContactAction, removeMemberAction, setContactAction, setMemberAction } from "./actions";

export const metadata: Metadata = { title: "Team und Ansprechpartner" };

// Wer arbeitet an diesem Auftrag – und wer darf beim Kunden was? Befugnisse gelten je Auftrag:
// Marketing liefert Material, die Geschäftsführung gibt Budget frei, die Buchhaltung erhält Rechnungen.

const RIGHTS = [
  { key: "portalAccess", label: "Portalzugang", short: "Portal" },
  { key: "canProvideMaterial", label: "liefert Material", short: "Material" },
  { key: "canApprove", label: "gibt Entwürfe frei", short: "Freigabe" },
  { key: "canApproveBudget", label: "gibt Budget frei", short: "Budget" },
  { key: "receivesInvoices", label: "erhält Rechnungen", short: "Rechnungen" },
  { key: "seesReports", label: "sieht Berichte", short: "Berichte" },
] as const;

const ROLE_SUGGESTIONS = ["Projektleitung", "Konzept", "Design", "Umsetzung", "Texte", "Kampagnen", "Mitarbeit"];
const ROWS = "lg:grid-cols-[minmax(0,1fr)_repeat(6,4.25rem)_minmax(0,11rem)]";

export default async function OrderTeamPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { order, perms } = await loadOrderFile(id);
  const open = order.status === "PREPARING" || order.status === "ACTIVE" || order.status === "PAUSED";
  const mayManage = perms.manage && order.status !== "CANCELLED";
  const memberIds = new Set([...order.members.map((m) => m.userId), ...(order.leadUserId ? [order.leadUserId] : [])]);
  const linkedIds = new Set(order.contacts.map((c) => c.contactId));

  const [candidates, otherContacts, openMaterial, openApprovals, offeredChanges, feeItems] = await Promise.all([
    mayManage
      ? db.user.findMany({
          where: { active: true, role: { not: "CLIENT" }, id: { notIn: [...memberIds] } },
          orderBy: { name: "asc" },
          select: { id: true, name: true, role: true, title: true, memberships: { where: { orderId: { not: id } }, select: { order: { select: { number: true } } }, take: 1 } },
        })
      : [],
    mayManage ? db.contact.findMany({ where: { companyId: order.companyId, archivedAt: null, id: { notIn: [...linkedIds] } }, orderBy: [{ lastName: "asc" }, { firstName: "asc" }], select: { id: true, firstName: true, lastName: true, position: true } }) : [],
    db.materialRequest.count({ where: { orderId: id, status: { in: ["REQUESTED", "UNSUITABLE", "REPLACEMENT_REQUESTED"] } } }),
    db.approvalRequest.count({ where: { orderId: id, status: "OPEN" } }),
    db.changeRequest.count({ where: { orderId: id, status: "OFFERED" } }),
    order.items.filter((i) => i.costKind !== "MEDIA_BUDGET" && i.status !== "CANCELLED").length,
  ]);

  const contacts = order.contacts.filter((c) => !c.contact.archivedAt).sort((a, b) => a.contact.lastName.localeCompare(b.contact.lastName, "de"));
  const holds = (key: (typeof RIGHTS)[number]["key"]) => contacts.some((c) => c.portalAccess && c[key]);
  // Rechnungen gehen auch an Kontakte ohne Portalzugang.
  const gaps = open
    ? [
        !holds("canProvideMaterial") ? `Niemand beim Kunden liefert Material${openMaterial ? ` – ${plural(openMaterial, "Anforderung ist", "Anforderungen sind")} offen` : ""}.` : null,
        !holds("canApprove") ? `Niemand beim Kunden gibt Entwürfe frei${openApprovals ? ` – ${plural(openApprovals, "Freigabe wartet", "Freigaben warten")}` : ""}.` : null,
        !holds("canApproveBudget") ? `Niemand beim Kunden gibt Budget frei${offeredChanges ? ` – ${plural(offeredChanges, "Nachtrag wartet", "Nachträge warten")} auf Entscheidung` : " – Nachträge lassen sich nicht im Portal bestätigen"}.` : null,
        feeItems > 0 && !contacts.some((c) => c.receivesInvoices) ? "Niemand beim Kunden erhält Rechnungen. Sie gehen dann an die allgemeine Rechnungsadresse." : null,
      ].filter((g): g is string => !!g)
    : [];

  const team = [...(order.leadUser ? [{ user: { ...order.leadUser, role: null as string | null }, role: "Verantwortlich", lead: true }] : []), ...order.members.filter((m) => m.userId !== order.leadUserId).map((m) => ({ user: m.user, role: m.role, lead: false }))];

  return (
    <div className="max-w-6xl">
      <p className="mb-5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Link href={`/auftraege/${order.id}`} className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={13} /> Übersicht
        </Link>
        <span className="label">Team und Ansprechpartner</span>
      </p>
      <div className="space-y-12">
      <Section
        title="Team der Agentur"
        description="Wer hier steht, sieht den Auftrag und kann Aufgaben übernehmen. Freie Mitarbeitende arbeiten in genau einem Auftrag."
        actions={
          mayManage && (
            <Dialog trigger={<><Icon name="plus" size={12} /> Person hinzufügen</>} triggerClassName="btn btn-secondary btn-sm" title="Person zum Team hinzufügen" description="Die Person wird benachrichtigt und sieht den Auftrag ab sofort.">
              {candidates.length === 0 ? (
                <p className="text-sm text-ink-mute">Alle aktiven Personen der Agentur gehören bereits zum Team.</p>
              ) : (
                <ActionForm action={setMemberAction} className="space-y-4">
                  <input type="hidden" name="orderId" value={order.id} />
                  <SelectField label="Person" name="userId" required defaultValue="" data-autofocus>
                    <option value="" disabled>
                      Bitte wählen
                    </option>
                    {candidates.map((c) => {
                      const elsewhere = c.role === "FREELANCER" ? c.memberships[0]?.order.number : null;
                      return (
                        <option key={c.id} value={c.id} disabled={!!elsewhere}>
                          {c.name} · {ROLE_LABELS[c.role]}
                          {elsewhere ? ` – bereits in ${elsewhere}` : ""}
                        </option>
                      );
                    })}
                  </SelectField>
                  <Field label="Rolle im Auftrag" name="role" maxLength={60} defaultValue="Mitarbeit" list="rollen" required />
                  <DialogActions>
                    <SubmitButton pendingLabel="Fügt hinzu …">Zum Team hinzufügen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              )}
            </Dialog>
          )
        }
      >
        <datalist id="rollen">
          {ROLE_SUGGESTIONS.map((r) => (
            <option key={r} value={r} />
          ))}
        </datalist>
        {team.length === 0 ? (
          <p className="border-y border-line py-6 text-sm text-ink-mute">Für diesen Auftrag ist niemand zuständig. Legen Sie in den Kopfdaten fest, wer verantwortlich ist.</p>
        ) : (
          <ul className="border-y border-line">
            {team.map(({ user, role, lead }) => (
              <li key={user.id} className="grid gap-x-6 gap-y-2 border-b border-line py-3 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                <div className="min-w-0 text-base">
                  <Person name={user.name} sub={[user.title, user.role === "FREELANCER" ? `${ROLE_LABELS.FREELANCER} · sieht nur diesen Auftrag, keine Finanzen` : null].filter(Boolean).join(" · ") || undefined} size={28} />
                </div>
                {lead || !mayManage ? (
                  <p className="text-sm text-ink-soft sm:text-right">
                    {role}
                    {lead && mayManage && <span className="block text-xs text-ink-mute">Verantwortung ändern Sie in den Kopfdaten.</span>}
                  </p>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <ActionForm action={setMemberAction} className="flex items-center gap-2" errorAsToast>
                      <input type="hidden" name="orderId" value={order.id} />
                      <input type="hidden" name="userId" value={user.id} />
                      <input name="role" defaultValue={role} maxLength={60} list="rollen" aria-label={`Rolle von ${user.name} im Auftrag`} className="input input-sm w-40 sm:w-56" />
                      <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="…">
                        Rolle speichern
                      </SubmitButton>
                    </ActionForm>
                    <ActionButton action={removeMemberAction} fields={{ orderId: order.id, userId: user.id }} className="btn btn-quiet btn-sm" confirm={`${user.name} aus dem Team entfernen? Der Auftrag ist für ${user.role === "FREELANCER" ? "die Person" : "Personen ohne Gesamtzugriff"} danach nicht mehr sichtbar.`}>
                      Entfernen
                    </ActionButton>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section
        title="Ansprechpartner beim Kunden"
        description="Befugnisse gelten nur für diesen Auftrag. Ohne Portalzugang sieht ein Kontakt nichts; Rechnungen kann er trotzdem per E-Mail erhalten."
        actions={
          mayManage &&
          (otherContacts.length > 0 ? (
            <Dialog trigger={<><Icon name="plus" size={12} /> Ansprechpartner zuordnen</>} triggerClassName="btn btn-secondary btn-sm" title="Ansprechpartner zuordnen" description={`Kontakte von ${order.company.name}, die noch nicht zu diesem Auftrag gehören.`}>
              <ActionForm action={setContactAction} className="space-y-4">
                <input type="hidden" name="orderId" value={order.id} />
                <SelectField label="Kontakt" name="contactId" required defaultValue="" data-autofocus>
                  <option value="" disabled>
                    Bitte wählen
                  </option>
                  {otherContacts.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.firstName} {c.lastName}
                      {c.position ? ` · ${c.position}` : ""}
                    </option>
                  ))}
                </SelectField>
                <Field label="Rolle im Auftrag" name="roleLabel" maxLength={80} placeholder="z. B. Marketing, Geschäftsführung, Buchhaltung" />
                <fieldset>
                  <legend className="label mb-2">Befugnisse</legend>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {RIGHTS.map((r) => (
                      <label key={r.key} className="flex items-center gap-2 text-base">
                        <input type="checkbox" name={r.key} className="check" defaultChecked={r.key === "portalAccess" || r.key === "canProvideMaterial" || r.key === "seesReports"} />
                        {r.label === "Portalzugang" ? r.label : r.label.charAt(0).toUpperCase() + r.label.slice(1)}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <DialogActions>
                  <SubmitButton pendingLabel="Ordnet zu …">Ansprechpartner zuordnen</SubmitButton>
                </DialogActions>
              </ActionForm>
            </Dialog>
          ) : perms.customers ? (
            <Link href={`/kunden/${order.companyId}/kontakte`} className="link text-sm">
              Kontakt in der Kundenakte anlegen
            </Link>
          ) : null)
        }
      >
        {gaps.length > 0 && (
          <ul className="notice notice-warn mb-4 space-y-1">
            {gaps.map((g) => (
              <li key={g}>{g}</li>
            ))}
          </ul>
        )}
        {contacts.length === 0 ? (
          <p className="border-y border-line py-6 text-sm text-ink-mute">Diesem Auftrag ist kein Ansprechpartner zugeordnet. Ohne Ansprechpartner kann der Kunde im Portal nichts sehen oder freigeben.</p>
        ) : (
          <div className="border-y border-line">
            <div className={`hidden gap-x-3 border-b border-line py-2 lg:grid ${ROWS}`} aria-hidden="true">
              <span className="label">Kontakt</span>
              {RIGHTS.map((r) => (
                <span key={r.key} className="label text-center">
                  {r.short}
                </span>
              ))}
              <span />
            </div>
            {contacts.map((c) => {
              const name = `${c.contact.firstName} ${c.contact.lastName}`;
              const invited = !!c.contact.user;
              const person = (
                <div className="min-w-0 text-base">
                  <Person name={name} sub={c.roleLabel ?? c.contact.position ?? undefined} size={28} tone="client" />
                  <p className="ml-9 mt-0.5 text-xs text-ink-mute [overflow-wrap:anywhere]">
                    {c.contact.email ?? "keine E-Mail-Adresse"}
                    {c.portalAccess && !invited && (
                      <>
                        {" · "}
                        {perms.customers ? (
                          <Link href={`/kunden/${order.companyId}/kontakte#kontakt-${c.contactId}`} className="text-amber underline decoration-amber-line underline-offset-2">
                            noch nicht ins Portal eingeladen
                          </Link>
                        ) : (
                          <span className="text-amber">noch nicht ins Portal eingeladen</span>
                        )}
                      </>
                    )}
                  </p>
                </div>
              );
              if (!mayManage) {
                const held = RIGHTS.filter((r) => c[r.key] && (r.key === "receivesInvoices" || r.key === "portalAccess" || c.portalAccess));
                return (
                  <div key={c.id} className="grid gap-x-6 gap-y-1 border-b border-line py-3 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:items-center">
                    {person}
                    <p className="text-sm text-ink-soft">{held.length ? held.map((r) => r.label).join(" · ") : "ohne Befugnisse in diesem Auftrag"}</p>
                  </div>
                );
              }
              return (
                <ActionForm key={c.id} action={setContactAction} errorAsToast className={`grid items-center gap-x-3 gap-y-3 border-b border-line py-3 last:border-b-0 ${ROWS}`}>
                  <input type="hidden" name="orderId" value={order.id} />
                  <input type="hidden" name="contactId" value={c.contactId} />
                  <input type="hidden" name="roleLabel" value={c.roleLabel ?? ""} />
                  {person}
                  <div className="col-span-full grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 lg:col-span-6 lg:grid-cols-6 lg:gap-x-3">
                    {RIGHTS.map((r) => (
                      <label key={r.key} className="flex items-center gap-2 text-sm lg:justify-center">
                        <input type="checkbox" name={r.key} className="check" defaultChecked={c[r.key]} aria-label={`${name}: ${r.label}`} />
                        <span className="lg:sr-only">{r.short}</span>
                      </label>
                    ))}
                  </div>
                  <div className="col-span-full flex flex-wrap items-center gap-2 lg:col-span-1 lg:justify-end">
                    <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="Speichert …">
                      Speichern
                    </SubmitButton>
                    <ActionButton action={removeContactAction} fields={{ orderId: order.id, contactId: c.contactId }} className="btn btn-quiet btn-sm" confirm={`${name} aus diesem Auftrag entfernen? Der Kontakt bleibt in der Kundenakte.`} ariaLabel={`${name} aus dem Auftrag entfernen`}>
                      Entfernen
                    </ActionButton>
                  </div>
                </ActionForm>
              );
            })}
          </div>
        )}
        <p className="mt-3 text-xs text-ink-mute">Ohne Portalzugang gelten Material, Freigabe, Budget und Berichte nicht – diese Häkchen werden beim Speichern entfernt.</p>
      </Section>
      </div>
    </div>
  );
}
