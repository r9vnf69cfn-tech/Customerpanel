import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { NavTabs, type TabItem } from "@/components/ui/nav-tabs";
import { State } from "@/components/ui/page";
import { Avatar } from "@/components/ui/person";
import { formatDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { COMPANY_STATUS } from "@/lib/labels";
import { websiteDomain } from "@/server/customers";
import { archiveCompanyAction, restoreCompanyAction, updateCompanyAction } from "./actions";
import { loadCompanyContacts, loadCompanyCounts, loadCompanyFile } from "./data";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const { company } = await loadCompanyFile(id);
  return { title: company.name };
}

/** Person im Kopf der Akte: Lange Namen brechen um, statt abgeschnitten zu werden. */
function Who({ name, sub, tone }: { name: string; sub?: string | null; tone?: "client" }) {
  return (
    <span className="flex min-w-0 items-start gap-2">
      <span className="mt-px flex-none">
        <Avatar name={name} size={22} tone={tone} />
      </span>
      <span className="min-w-0">
        <span className="block [overflow-wrap:anywhere]">{name}</span>
        {sub && <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">{sub}</span>}
      </span>
    </span>
  );
}

export default async function CompanyFileLayout({ children, params }: { children: ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { company, perms, openOrders } = await loadCompanyFile(id);
  const [counts, contacts] = await Promise.all([loadCompanyCounts(id), loadCompanyContacts(id)]);
  const staff = perms.manage ? await db.user.findMany({ where: { OR: [{ active: true, role: { in: ["OWNER", "PROJECT_LEAD", "STAFF"] } }, { id: company.accountManagerId ?? "" }] }, select: { id: true, name: true }, orderBy: { name: "asc" } }) : [];

  const base = `/kunden/${company.id}`;
  const status = COMPANY_STATUS[company.status];
  const primary = contacts.find((c) => c.isPrimary && !c.archivedAt) ?? contacts.find((c) => !c.archivedAt) ?? null;
  const domain = websiteDomain(company.website);

  const tabs: TabItem[] = [
    { href: base, label: "Übersicht", exact: true },
    ...(perms.full ? [{ href: `${base}/kontakte`, label: "Kontakte" }] : []),
    { href: `${base}/marken`, label: "Marken" },
    ...(perms.full ? [{ href: `${base}/rechnungsadressen`, label: "Rechnungsadressen" }] : []),
    { href: `${base}/zugaenge`, label: "Zugänge", count: counts.access, tone: "warn" as const },
    { href: `${base}/wissen`, label: "Wissen", count: perms.full ? counts.facts : undefined },
    { href: `${base}/verlauf`, label: "Verlauf" },
  ];

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Link href="/kunden" className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={12} /> Kunden
        </Link>
        <Link href={`/assistent?kunde=${company.id}`} className="btn btn-quiet btn-sm ml-auto">
          <Icon name="sparkle" size={13} /> Assistent
        </Link>
        {perms.manage && (
          <div className="flex flex-wrap items-center gap-1">
            {!company.archivedAt && (
              <Dialog trigger={<><Icon name="edit" size={13} /> Stammdaten bearbeiten</>} triggerClassName="btn btn-quiet btn-sm" title="Stammdaten des Kunden" wide>
                <ActionForm action={updateCompanyAction} className="grid gap-4 sm:grid-cols-2">
                  <input type="hidden" name="companyId" value={company.id} />
                  <input type="hidden" name="version" value={company.updatedAt.getTime()} />
                  <Field label="Firma" name="name" defaultValue={company.name} required maxLength={160} data-autofocus hint="So erscheint der Kunde in Listen und im Portal." />
                  <Field label="Firmierung laut Register" name="legalName" defaultValue={company.legalName ?? ""} maxLength={200} hint="Nur, wenn sie vom Namen abweicht." />
                  <SelectField label="Zustand" name="status" defaultValue={company.status === "ARCHIVED" ? "FORMER" : company.status}>
                    <option value="PROSPECT">Interessent</option>
                    <option value="ACTIVE">Kunde</option>
                    <option value="FORMER">Ehemaliger Kunde</option>
                  </SelectField>
                  <SelectField label="Betreuung durch" name="accountManagerId" defaultValue={company.accountManagerId ?? ""}>
                    <option value="">Niemand zugeordnet</option>
                    {staff.map((person) => (
                      <option key={person.id} value={person.id}>
                        {person.name}
                      </option>
                    ))}
                  </SelectField>
                  <Field label="Branche" name="industry" defaultValue={company.industry ?? ""} maxLength={120} />
                  <Field label="Website" name="website" defaultValue={company.website ?? ""} maxLength={300} inputMode="url" />
                  <Field label="Herkunft" name="origin" defaultValue={company.origin ?? ""} maxLength={160} hint="Wie kam der Kontakt zustande?" />
                  <Field label="Zahlungsziel in Tagen" name="paymentTermDays" type="number" min={0} max={120} defaultValue={company.paymentTermDays ?? ""} hint="Leer: Vorgabe der Agentur. Gilt für neue Angebote, Aufträge und Rechnungen." />
                  <Field label="USt-IdNr." name="vatId" defaultValue={company.vatId ?? ""} maxLength={40} hint="Gilt, wenn die Rechnungsadresse keine eigene trägt." />
                  <Field label="Leitweg-ID" name="leitwegId" defaultValue={company.leitwegId ?? ""} maxLength={60} hint="Nur für öffentliche Auftraggeber (E-Rechnung)." />
                  <TextArea label="Interne Notiz" name="notes" defaultValue={company.notes ?? ""} rows={3} maxLength={4000} className="sm:col-span-2" hint="Nur für die Agentur sichtbar. Keine Passwörter." />
                  <div className="sm:col-span-2">
                    <DialogActions>
                      <SubmitButton pendingLabel="Speichert …">Stammdaten speichern</SubmitButton>
                    </DialogActions>
                  </div>
                </ActionForm>
              </Dialog>
            )}
            {company.archivedAt ? (
              <ActionButton action={restoreCompanyAction} fields={{ companyId: company.id }} className="btn btn-secondary btn-sm">
                <Icon name="refresh" size={13} /> Kunde wiederherstellen
              </ActionButton>
            ) : (
              <ActionButton
                action={archiveCompanyAction}
                fields={{ companyId: company.id }}
                className="btn btn-quiet btn-sm"
                confirm={`${company.name} archivieren? Der Kunde verschwindet aus den Listen. Akte, Belege und Verlauf bleiben erhalten.`}
                disabled={openOrders.length > 0}
                title={openOrders.length > 0 ? "Erst möglich, wenn kein Auftrag mehr läuft." : undefined}
              >
                <Icon name="archive" size={13} /> Archivieren
              </ActionButton>
            )}
          </div>
        )}
      </div>

      <header className="grid gap-x-10 gap-y-5 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="label num">{company.number}</span>
            <State tone={status.tone}>{status.label}</State>
            {company.industry && <span className="label font-normal normal-case tracking-normal text-ink-mute">{company.industry}</span>}
          </p>
          <h1 className="mt-1.5 text-2xl [overflow-wrap:anywhere]">{company.name}</h1>
          {(perms.full && company.legalName && company.legalName !== company.name) || domain ? (
            <p className="mt-0.5 flex flex-wrap items-baseline gap-x-2.5 text-md text-ink-soft [overflow-wrap:anywhere]">
              {perms.full && company.legalName && company.legalName !== company.name && <span>{company.legalName}</span>}
              {domain && company.website && (
                <a href={company.website} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline decoration-line-strong underline-offset-[3px] hover:decoration-ink">
                  {domain} <Icon name="external" size={11} />
                </a>
              )}
            </p>
          ) : null}
          {company.archivedAt && (
            <p className="mt-3 text-sm text-ink-mute">
              Archiviert am <span className="num">{formatDay(toDay(company.archivedAt))}</span>. Die Akte ist nur noch zum Nachlesen da.
            </p>
          )}
        </div>
        <dl className="grid grid-cols-2 content-start gap-x-6 gap-y-3 lg:grid-cols-1 lg:border-l lg:border-line lg:pl-8">
          <div className="min-w-0">
            <dt className="label">Betreuung durch</dt>
            <dd className="mt-1 text-base">{company.accountManager ? <Who name={company.accountManager.name} sub={company.accountManager.title} /> : <span className="text-ink-mute">Niemand zugeordnet</span>}</dd>
          </div>
          <div className="min-w-0">
            <dt className="label">{perms.full ? "Hauptansprechpartner" : "Ansprechpartner"}</dt>
            <dd className="mt-1 text-base">
              {primary ? (
                <Who name={primary.name} sub={primary.position ?? primary.email} tone="client" />
              ) : (
                <span className="text-ink-mute">Noch keiner angelegt</span>
              )}
            </dd>
          </div>
        </dl>
      </header>

      <div className="mt-6">
        <NavTabs items={tabs} label="Bereiche der Kundenakte" />
      </div>
      <div className="pt-6">{children}</div>
    </div>
  );
}
