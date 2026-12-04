import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { FilterBar, FilterReset, FilterSearch } from "@/components/ui/filter-bar";
import { ActionButton, ActionForm, CheckField, SelectField, SubmitButton } from "@/components/ui/form";
import { EmptyState, Money, Section, State } from "@/components/ui/page";
import { companyScope } from "@/lib/access";
import { addDays, formatDay, formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { labelOf, ORDER_STATUS } from "@/lib/labels";
import { param, type RawParams } from "@/lib/params";
import { ROLE_LABELS, type RoleKey } from "@/lib/permissions";
import { can, requirePermission, type SessionUser } from "@/lib/session";
import { customerOffboardingCheck, staffOffboardingCheck } from "@/server/retention";
import { cancelCustomerOffboardingAction, completeCustomerOffboardingAction, completeStaffOffboardingAction, handOverWorkAction, revokePortalAccessAction, startCustomerOffboardingAction } from "../actions";
import { ExportDialog } from "../export-dialog";
import { DATA_PATH } from "../tabs";

const PATH = `${DATA_PATH}/offboarding`;

function Step({ no, title, done, doneLabel = "erledigt", openLabel = "offen", children }: { no: number; title: string; done: boolean; doneLabel?: string; openLabel?: string; children: ReactNode }) {
  return (
    <li className="grid gap-x-5 gap-y-2 border-b border-line py-4 sm:grid-cols-[1.75rem_minmax(0,1fr)]">
      <span className="num text-md font-semibold text-ink-mute" aria-hidden>
        {no}
      </span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h3 className="text-md font-semibold text-ink">{title}</h3>
          <State tone={done ? "ok" : "warn"}>{done ? doneLabel : openLabel}</State>
        </div>
        <div className="mt-1.5 grid gap-2 text-sm text-ink-soft">{children}</div>
      </div>
    </li>
  );
}

const Back = () => (
  <Link href={PATH} className="link text-sm">
    ← Zur Übersicht
  </Link>
);

async function CustomerChecklist({ user, companyId }: { user: SessionUser; companyId: string }) {
  // Zugriff auf genau diesen Kunden – eine ID aus der Adresse ist kein Nachweis.
  const visible = await db.company.findFirst({ where: { id: companyId, ...companyScope(user) }, select: { id: true } });
  if (!visible) notFound();
  const check = await customerOffboardingCheck(db, companyId);
  const { company } = check;
  const started = !!company.offboardingAt;
  const archived = !!company.archivedAt;
  const seesMoney = can(user, "finance.view");
  const openSum = check.openInvoices.reduce((sum, i) => sum + i.openCents, 0);
  const portalDone = check.portalAccess.length === 0 && check.pendingInvitations === 0;
  const ordersDone = check.openOrders.length === 0 && check.runningContracts.length === 0;
  const invoicesDone = check.openInvoices.length === 0 && check.invoiceDrafts === 0;

  return (
    <div>
      <Back />
      <div className="mt-3 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <p className="label">Offboarding Kunde · {company.number}</p>
          <h2 className="mt-1 text-xl [overflow-wrap:anywhere]">{company.name}</h2>
          <p className="mt-1 text-sm text-ink-mute">
            {archived ? `Abgeschlossen und archiviert am ${formatDay(company.archivedAt)}.` : started ? `Begonnen am ${formatInstant(company.offboardingAt)}.` : "Noch nicht begonnen. Die Prüfliste zeigt den heutigen Stand."}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href={`/kunden/${company.id}`} className="btn btn-quiet btn-sm">
            Kundenakte öffnen
          </Link>
          {!started && !archived && (
            <ActionButton action={startCustomerOffboardingAction} fields={{ companyId: company.id }} className="btn btn-primary btn-sm">
              Offboarding beginnen
            </ActionButton>
          )}
          {started && !archived && (
            <ActionButton action={cancelCustomerOffboardingAction} fields={{ companyId: company.id }} className="btn btn-quiet btn-sm" confirm="Offboarding abbrechen? Bereits gesperrte Portalzugänge bleiben gesperrt.">
              Offboarding abbrechen
            </ActionButton>
          )}
        </div>
      </div>

      {archived && company.deleteAfter && (
        <p className="notice mt-4 max-w-3xl">
          Aufbewahrung bis <span className="num">{formatDay(addDays(company.deleteAfter, -1))}</span>. Danach erscheint der Kunde in der Vorschau unter „Aufbewahrung“ und kann mit einem bestätigten Lauf anonymisiert werden. Belege bleiben erhalten.
        </p>
      )}

      <ol className="mt-5 border-t border-line-strong">
        <Step no={1} title="Aufträge und Verträge beenden" done={ordersDone}>
          {ordersDone ? (
            <p>Kein laufender Auftrag, kein laufender Vertrag.</p>
          ) : (
            <ul className="grid gap-1">
              {check.openOrders.map((order) => (
                <li key={order.id} className="[overflow-wrap:anywhere]">
                  <Link href={`/auftraege/${order.id}`} className="link">
                    <span className="num">{order.number}</span> {order.title}
                  </Link>{" "}
                  <span className="text-ink-mute">· {labelOf(ORDER_STATUS, order.status)} – in der Auftragsakte abschließen oder stornieren</span>
                </li>
              ))}
              {check.runningContracts.map((contract) => (
                <li key={contract.id} className="[overflow-wrap:anywhere]">
                  <Link href={`/auftraege/${contract.orderId}`} className="link">
                    <span className="num">{contract.number}</span> {contract.title}
                  </Link>{" "}
                  <span className="text-ink-mute">· Vertrag läuft{contract.endDate ? ` bis ${formatDay(contract.endDate)}` : ""} – kündigen oder beenden</span>
                </li>
              ))}
            </ul>
          )}
        </Step>

        <Step no={2} title="Rechnungen klären" done={invoicesDone} openLabel={check.invoiceDrafts ? "offen" : "zu bestätigen"}>
          {invoicesDone ? (
            <p>Keine offene Rechnung, kein Rechnungsentwurf.</p>
          ) : (
            <>
              {check.openInvoices.length > 0 && (
                <p>
                  <span className="num">{check.openInvoices.length}</span> {check.openInvoices.length === 1 ? "offene Rechnung" : "offene Rechnungen"}
                  {seesMoney && (
                    <>
                      , zusammen <Money cents={openSum} />
                    </>
                  )}
                  : {check.openInvoices.map((i) => i.number ?? "–").join(", ")}. Offene Rechnungen bleiben nach dem Archivieren in den Finanzen sichtbar und mahnbar.
                </p>
              )}
              {check.invoiceDrafts > 0 && (
                <p>
                  <span className="num">{check.invoiceDrafts}</span> {check.invoiceDrafts === 1 ? "Rechnungsentwurf" : "Rechnungsentwürfe"} – ausstellen oder verwerfen.
                </p>
              )}
              {seesMoney && (
                <p>
                  <Link href="/finanzen/rechnungen" className="link">
                    Zu den Rechnungen
                  </Link>
                </p>
              )}
            </>
          )}
        </Step>

        <Step no={3} title="Portalzugänge entziehen" done={portalDone}>
          {portalDone ? (
            <p>Kein Ansprechpartner kann sich mehr im Kundenportal anmelden, keine Einladung ist offen.</p>
          ) : (
            <>
              <p>
                {check.portalAccess.length > 0 ? <>Aktiv: {check.portalAccess.map((c) => c.name).join(", ")}.</> : "Kein aktives Konto."}
                {check.pendingInvitations > 0 && <> {check.pendingInvitations} offene {check.pendingInvitations === 1 ? "Einladung" : "Einladungen"}.</>}
              </p>
              {started && !archived && (
                <div>
                  <ActionButton action={revokePortalAccessAction} fields={{ companyId: company.id }} className="btn btn-secondary btn-sm" confirm={`Alle Portalzugänge von ${company.name} sperren? Laufende Sitzungen enden sofort.`}>
                    Alle Portalzugänge sperren
                  </ActionButton>
                </div>
              )}
            </>
          )}
        </Step>

        <Step no={4} title="Daten übergeben" done={!!check.lastExport}>
          {check.lastExport ? (
            <p>
              Export erstellt am <span className="num">{formatInstant(check.lastExport.at)}</span> von {check.lastExport.by ?? "–"} ({check.lastExport.internal ? "mit internen Angaben – nicht zur Übergabe geeignet" : "zur Übergabe"}). Die Datei liegt unter{" "}
              <Link href={DATA_PATH} className="link">
                Kundenexport
              </Link>
              .
            </p>
          ) : (
            <p>Erstellen Sie den Export und übergeben Sie die ZIP-Datei dem Kunden auf einem vereinbarten Weg.</p>
          )}
          {started &&
            !archived &&
            (can(user, "data.export") ? (
              <div>
                <ExportDialog companyId={company.id} companyName={company.name} trigger={check.lastExport ? "Export erneut erstellen" : "Export erstellen"} />
              </div>
            ) : (
              <p className="text-ink-mute">Für den Export fehlt Ihrem Konto das Recht „Daten exportieren“.</p>
            ))}
        </Step>

        <Step no={5} title="Archivieren" done={archived} openLabel={check.blocking.length ? "noch nicht möglich" : "bereit"}>
          {archived ? (
            <p>Der Kunde ist archiviert. Akte, Dateien und Belege bleiben erhalten.</p>
          ) : !started ? (
            <p>Beginnen Sie das Offboarding, um die Schritte auszuführen.</p>
          ) : check.blocking.length > 0 ? (
            <ul className="grid gap-0.5">
              {check.blocking.map((text) => (
                <li key={text}>– {text}</li>
              ))}
            </ul>
          ) : (
            <ActionForm action={completeCustomerOffboardingAction} className="grid gap-3" confirm={`${company.name} jetzt archivieren und das Offboarding abschließen?`}>
              <input type="hidden" name="companyId" value={company.id} />
              <p>
                Der Kunde wird archiviert. Die Aufbewahrung endet nach heutigem Stand am <span className="num">{formatDay(addDays(check.retentionEnds, -1))}</span>; bis dahin bleibt alles unverändert.
              </p>
              {check.openInvoices.length > 0 && <CheckField name="acceptOpenInvoices" label="Trotz offener Rechnungen archivieren" hint="Die Rechnungen bleiben offen und in den Finanzen sichtbar." />}
              <div>
                <SubmitButton pendingLabel="Wird abgeschlossen …">Offboarding abschließen</SubmitButton>
              </div>
            </ActionForm>
          )}
        </Step>
      </ol>
    </div>
  );
}

async function StaffChecklist({ userId }: { userId: string }) {
  const exists = await db.user.findFirst({ where: { id: userId, role: { not: "CLIENT" } }, select: { id: true } });
  if (!exists) notFound();
  const [check, people] = await Promise.all([
    staffOffboardingCheck(db, userId),
    db.user.findMany({ where: { active: true, role: { notIn: ["CLIENT", "FREELANCER"] }, id: { not: userId } }, orderBy: { name: "asc" }, select: { id: true, name: true, role: true } }),
  ]);
  const { user } = check;
  const rows: [string, number][] = [
    ["Offene Aufgaben", check.openTasks],
    ["Verantwortete laufende Aufträge", check.ledOrders.length],
    ["Nächste Schritte in Aufträgen", check.nextSteps],
    ["Betreute Kunden", check.managedCompanies],
    ["Offene Anfragen", check.openLeads],
    ["Laufende Verträge", check.contracts],
    ["Offene Tickets", check.tickets],
    ["Offene Zusagen", check.commitments],
  ];
  return (
    <div>
      <Back />
      <div className="mt-3">
        <p className="label">Offboarding Mitarbeitende · {ROLE_LABELS[user.role as RoleKey] ?? user.role}</p>
        <h2 className="mt-1 text-xl [overflow-wrap:anywhere]">{user.name}</h2>
        <p className="mt-1 text-sm text-ink-mute [overflow-wrap:anywhere]">
          {user.email} · {user.active ? "Konto aktiv" : "Konto gesperrt"}
        </p>
      </div>
      <ol className="mt-5 border-t border-line-strong">
        <Step no={1} title="Zuständigkeiten übergeben" done={check.total === 0}>
          <table className="tbl max-w-md">
            <tbody>
              {rows.map(([label, count]) => (
                <tr key={label}>
                  <td>{label}</td>
                  <td className={`num text-right ${count ? "font-semibold text-ink" : "text-ink-mute"}`}>{count}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {check.ledOrders.length > 0 && <p className="[overflow-wrap:anywhere]">Aufträge: {check.ledOrders.map((o) => `${o.number} ${o.title}`).join(" · ")}</p>}
          {check.total > 0 &&
            (people.length === 0 ? (
              <p>Es gibt keine weitere aktive Person, die übernehmen könnte.</p>
            ) : (
              <ActionForm action={handOverWorkAction} className="mt-1 flex max-w-xl flex-wrap items-end gap-3" confirm={`Alle offenen Zuständigkeiten von ${user.name} übergeben?`}>
                <input type="hidden" name="fromUserId" value={user.id} />
                <SelectField name="toUserId" label="Übernimmt" required defaultValue="" className="min-w-[14rem] flex-1">
                  <option value="" disabled>
                    Person wählen
                  </option>
                  {people.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({ROLE_LABELS[p.role as RoleKey]})
                    </option>
                  ))}
                </SelectField>
                <SubmitButton className="btn btn-secondary" pendingLabel="Wird übergeben …">
                  Alles übergeben
                </SubmitButton>
              </ActionForm>
            ))}
          <p className="text-ink-mute">Erledigte Aufgaben, erfasste Zeiten und der Verlauf bleiben unter dem Namen der Person erhalten.</p>
        </Step>
        <Step no={2} title="Zugang sperren" done={!user.active}>
          {!user.active ? (
            <p>Das Konto ist gesperrt, alle Sitzungen sind beendet. Wieder aktivieren lässt es sich unter Benutzer und Rollen.</p>
          ) : (
            <>
              <p>
                Die Person kann sich danach nicht mehr anmelden; <span className="num">{check.sessions}</span> laufende {check.sessions === 1 ? "Sitzung endet" : "Sitzungen enden"} sofort. Das Konto wird nicht gelöscht.
              </p>
              <div>
                <ActionButton action={completeStaffOffboardingAction} fields={{ userId: user.id }} className="btn btn-danger btn-sm" disabled={check.total > 0} title={check.total > 0 ? "Zuerst die Zuständigkeiten übergeben" : undefined} confirm={`Zugang von ${user.name} jetzt sperren?`}>
                  Zugang sperren
                </ActionButton>
              </div>
            </>
          )}
        </Step>
      </ol>
    </div>
  );
}

export default async function OffboardingPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("settings.agency");
  const params = await searchParams;
  const companyId = param(params, "kunde");
  const personId = param(params, "person");
  const mayUsers = can(user, "settings.users");
  if (companyId) return <CustomerChecklist user={user} companyId={companyId} />;
  if (personId) {
    if (!mayUsers) notFound();
    return <StaffChecklist userId={personId} />;
  }

  const q = param(params, "q")?.trim();
  const [companies, people] = await Promise.all([
    db.company.findMany({
      where: { AND: [companyScope(user), { archivedAt: null, status: { not: "PROSPECT" } }, q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { number: { contains: q, mode: "insensitive" } }] } : {}] },
      orderBy: [{ offboardingAt: { sort: "desc", nulls: "last" } }, { name: "asc" }],
      take: 40,
      select: { id: true, number: true, name: true, offboardingAt: true },
    }),
    mayUsers ? db.user.findMany({ where: { role: { not: "CLIENT" }, active: true }, orderBy: { name: "asc" }, select: { id: true, name: true, role: true } }) : Promise.resolve([]),
  ]);

  return (
    <div className="grid gap-10 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <Section title="Kunde verabschieden" description="Eine Prüfliste führt durch offene Rechnungen, laufende Verträge, Portalzugänge, die Übergabe der Daten und das Archivieren.">
        <FilterBar label="Kunden filtern" className="mb-3">
          <FilterSearch placeholder="Name oder Kundennummer" defaultValue={q} />
          <FilterReset href={PATH} active={!!q} />
        </FilterBar>
        {companies.length === 0 ? (
          <EmptyState icon="search" title={q ? "Kein Kunde passt zu dieser Suche." : "Kein Kunde vorhanden."}>
            Archivierte Kunden finden Sie unter „Archiv“.
          </EmptyState>
        ) : (
          <ul className="border-t border-line-strong">
            {companies.map((company) => (
              <li key={company.id} className="flex flex-wrap items-baseline justify-between gap-x-5 gap-y-1 border-b border-line py-2.5">
                <div className="min-w-0">
                  <p className="text-ink [overflow-wrap:anywhere]">
                    <span className="num mr-2 text-sm text-ink-mute">{company.number}</span>
                    {company.name}
                  </p>
                  {company.offboardingAt && <p className="text-sm text-amber">Offboarding läuft seit {formatDay(company.offboardingAt)}</p>}
                </div>
                <Link href={`${PATH}?kunde=${company.id}`} className="link text-sm">
                  {company.offboardingAt ? "Prüfliste fortsetzen" : "Prüfliste öffnen"}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Mitarbeitende verabschieden" description="Aufgaben und Zuständigkeiten übergeben, dann den Zugang sperren.">
        {!mayUsers ? (
          <p className="border-t border-line py-4 text-sm text-ink-mute">Dafür braucht Ihr Konto das Recht „Benutzer und Rollen verwalten“.</p>
        ) : (
          <ul className="border-t border-line-strong">
            {people.map((person) => (
              <li key={person.id} className="flex flex-wrap items-baseline justify-between gap-x-5 gap-y-1 border-b border-line py-2.5">
                <p className="min-w-0 text-ink [overflow-wrap:anywhere]">
                  {person.name} <span className="text-sm text-ink-mute">· {ROLE_LABELS[person.role as RoleKey]}</span>
                </p>
                {person.id === user.id ? (
                  <span className="text-sm text-ink-mute">Ihr eigenes Konto</span>
                ) : (
                  <Link href={`${PATH}?person=${person.id}`} className="link text-sm">
                    Prüfliste öffnen
                  </Link>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
