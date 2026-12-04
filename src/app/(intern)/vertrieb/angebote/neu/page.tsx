import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { FilterBar, FilterSearch } from "@/components/ui/filter-bar";
import { ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Fact, PageHeader, Pagination, State } from "@/components/ui/page";
import { companyScope } from "@/lib/access";
import { addDays, formatDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { COMPANY_STATUS } from "@/lib/labels";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import type { Prisma } from "@/generated/prisma/client";
import { createQuoteAction } from "./actions";

export const metadata: Metadata = { title: "Angebot anlegen" };

const PAGE_SIZE = 20;
const PATH = "/vertrieb/angebote/neu";

export default async function NewQuotePage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("sales.manage");
  const params = await searchParams;
  const companyId = param(params, "kunde");
  const leadId = param(params, "anfrage");
  const q = param(params, "q");
  const page = pageParam(params);

  const lead = leadId ? await db.lead.findUnique({ where: { id: leadId }, select: { id: true, companyName: true, contactName: true, companyId: true, contactId: true, services: true, desiredStart: true } }) : null;
  if (leadId && !lead) notFound();
  // Eine Anfrage mit zugeordnetem Kunden führt direkt zu den Angaben.
  if (lead?.companyId && !companyId) redirect(hrefWith(PATH, params, { kunde: lead.companyId, q: null, seite: null }));

  const back = (
    <Link href={lead ? `/vertrieb/anfragen/${lead.id}` : "/vertrieb/angebote"} className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
      <Icon name="arrow-left" size={12} /> {lead ? "Anfrage" : "Angebote"}
    </Link>
  );

  if (!companyId) {
    const where: Prisma.CompanyWhereInput = {
      AND: [companyScope(user), { archivedAt: null }, q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { legalName: { contains: q, mode: "insensitive" } }, { number: { contains: q, mode: "insensitive" } }] } : {}],
    };
    const [total, companies] = await Promise.all([
      db.company.count({ where }),
      db.company.findMany({ where, orderBy: { name: "asc" }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, select: { id: true, name: true, number: true, status: true, locations: { where: { isMain: true }, select: { city: true }, take: 1 } } }),
    ]);
    return (
      <div className="max-w-3xl">
        {back}
        <PageHeader
          eyebrow="Angebot anlegen · Schritt 1 von 2"
          title="Für wen ist das Angebot?"
          description={lead ? `Zur Anfrage von ${lead.companyName} gibt es noch keinen Kunden. Wählen Sie einen bestehenden Kunden oder legen Sie ihn zuerst in der Anfrage an.` : "Preise und Zahlungsziel richten sich nach dem gewählten Kunden."}
        />
        <FilterBar label="Kunden suchen" className="mb-3">
          <FilterSearch placeholder="Firma oder Kundennummer" defaultValue={q} className="w-full sm:w-96" />
        </FilterBar>
        {companies.length === 0 ? (
          <EmptyState
            icon="building"
            title={q ? `Kein Kunde passt zu „${q}“.` : "Noch kein Kunde angelegt."}
            action={
              <Link href="/kunden" className="btn btn-secondary btn-sm">
                Zu den Kunden
              </Link>
            }
          >
            Ein Angebot braucht einen Kunden mit Anschrift. Legen Sie ihn unter „Kunden“ an und kommen Sie dann hierher zurück.
          </EmptyState>
        ) : (
          <>
            <ul className="border-t border-line-strong">
              {companies.map((company) => {
                const state = COMPANY_STATUS[company.status];
                return (
                  <li key={company.id} className="border-b border-line">
                    <Link href={hrefWith(PATH, params, { kunde: company.id, q: null, seite: null })} className="flex items-baseline justify-between gap-4 py-2.5 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025]">
                      <span className="min-w-0">
                        <span className="font-medium text-ink [overflow-wrap:anywhere]">{company.name}</span>
                        <span className="num block text-sm text-ink-mute">
                          {company.number}
                          {company.locations[0]?.city ? ` · ${company.locations[0].city}` : ""}
                        </span>
                      </span>
                      <span className="flex flex-none items-center gap-3 text-sm">
                        <State tone={state.tone}>{state.label}</State>
                        <Icon name="arrow-right" size={12} className="text-ink-mute" />
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
            <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith(PATH, params, { seite: p === 1 ? null : p })} />
          </>
        )}
      </div>
    );
  }

  const company = await db.company.findFirst({
    where: { id: companyId, archivedAt: null, ...companyScope(user) },
    include: {
      contacts: { where: { archivedAt: null }, orderBy: [{ isPrimary: "desc" }, { lastName: "asc" }] },
      brands: { orderBy: [{ isDefault: "desc" }, { name: "asc" }] },
      customerPrices: { select: { id: true } },
    },
  });
  if (!company) notFound();
  const agency = await getAgency();
  const today = todayFn(agency.timezone);
  const defaultContact = (lead?.contactId && company.contacts.find((c) => c.id === lead.contactId)?.id) || company.contacts[0]?.id || "";
  const suggestedTitle = lead?.services.length ? lead.services.join(" und ") : "";

  return (
    <div className="max-w-3xl">
      {back}
      <PageHeader eyebrow="Angebot anlegen · Schritt 2 von 2" title={company.name} description={lead ? `Aus der Anfrage von ${lead.contactName || lead.companyName}.` : undefined} />
      <dl className="mb-6 grid grid-cols-2 gap-x-6 gap-y-3 border-y border-line py-3 sm:grid-cols-4">
        <Fact label="Kundennummer">
          <span className="num">{company.number}</span>
        </Fact>
        <Fact label="Preisstichtag">
          <span className="num">{formatDay(today)}</span>
        </Fact>
        <Fact label="Gültig bis">
          <span className="num">{formatDay(addDays(today, agency.quoteValidDays))}</span>
        </Fact>
        <Fact label="Zahlungsziel">
          <span className="num">{company.paymentTermDays ?? agency.paymentTermDays} Tage</span>
        </Fact>
      </dl>
      <ActionForm action={createQuoteAction} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="companyId" value={company.id} />
        {lead && <input type="hidden" name="leadId" value={lead.id} />}
        <Field label="Titel des Angebots" name="title" required maxLength={160} defaultValue={suggestedTitle} placeholder="z. B. Neue Website und Google Ads" className="sm:col-span-2" autoFocus hint="Steht als Betreff im Angebot und wird später der Titel des Auftrags." />
        <SelectField label="Empfänger" name="contactId" defaultValue={defaultContact} hint={company.contacts.length === 0 ? "Für diesen Kunden ist noch kein Kontakt angelegt. Ohne Empfänger lässt sich das Angebot nicht versenden." : undefined}>
          {company.contacts.length === 0 && <option value="">Kein Kontakt vorhanden</option>}
          {company.contacts.map((contact) => (
            <option key={contact.id} value={contact.id}>
              {contact.firstName} {contact.lastName}
              {contact.position ? ` – ${contact.position}` : ""}
            </option>
          ))}
        </SelectField>
        {company.brands.length > 1 ? (
          <SelectField label="Marke" name="brandId" defaultValue={company.brands[0].id}>
            {company.brands.map((brand) => (
              <option key={brand.id} value={brand.id}>
                {brand.name}
              </option>
            ))}
          </SelectField>
        ) : (
          company.brands[0] && <input type="hidden" name="brandId" value={company.brands[0].id} />
        )}
        <Field label="Gewünschter Start" name="desiredStart" type="date" hint={lead?.desiredStart ? `Laut Anfrage: ${lead.desiredStart}` : "Leer lassen, wenn noch offen."} />
        <p className="text-sm text-ink-mute sm:col-span-2">
          Das Angebot verwendet die am Preisstichtag gültige Preisliste
          {company.customerPrices.length > 0 ? ` und die ${company.customerPrices.length === 1 ? "eine individuelle Preisvereinbarung" : `${company.customerPrices.length} individuellen Preisvereinbarungen`} dieses Kunden` : ""}. Positionen fügen Sie im nächsten Schritt ein.
        </p>
        <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
          <SubmitButton pendingLabel="Legt an …">Angebot anlegen</SubmitButton>
          {!lead?.companyId && (
            <Link href={hrefWith(PATH, params, { kunde: null })} className="btn btn-quiet">
              Anderen Kunden wählen
            </Link>
          )}
        </div>
      </ActionForm>
    </div>
  );
}
