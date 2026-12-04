import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AiSummary } from "@/components/assistant/ai-summary";
import { EntryGroupList, SourceLink } from "@/components/assistant/entry-list";
import { NotesWorkbench } from "@/components/assistant/notes-workbench";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader, State } from "@/components/ui/page";
import { orderScope } from "@/lib/access";
import { seesAmounts } from "@/lib/activity-view";
import { formatDay, formatDayWeekday, relativeDay, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { ORDER_STATUS } from "@/lib/labels";
import { param, paramOf, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requireStaff, type SessionUser } from "@/lib/session";
import { meetingBriefing } from "@/server/assistant/briefing";
import { closingHints } from "@/server/assistant/closing";
import { resolveContext, type AssistantContext } from "@/server/assistant/context";
import { customerPromises } from "@/server/assistant/promises";
import { assistantConfigured } from "@/server/assistant/provider";
import { CHECK_AREAS, startCheck, type CheckArea } from "@/server/assistant/start-check";
import { adoptSuggestionAction, suggestFromNotesAction, summarizeAction } from "./actions";

export const metadata: Metadata = { title: "Assistent" };

const TOPICS = ["versprechen", "gespraech", "start", "notizen", "abschluss"] as const;
type Topic = (typeof TOPICS)[number];
const TOPIC_LABEL: Record<Topic, { label: string; hint: string; needsOrder: boolean }> = {
  versprechen: { label: "Was haben wir versprochen?", hint: "Zusagen, Umfang, Termine, Entscheidungen", needsOrder: false },
  gespraech: { label: "Gespräch vorbereiten", hint: "Entscheidungen, Ergebnisse, offene Anliegen", needsOrder: false },
  start: { label: "Ist der Auftrag startklar?", hint: "Entscheider, Liefergegenstände, Zahlungsplan", needsOrder: true },
  notizen: { label: "Notizen auswerten", hint: "Entwürfe für Aufgaben und Nachträge", needsOrder: true },
  abschluss: { label: "Vorlage verbessern", hint: "Wiederholt ergänzte Aufgaben beim Abschluss", needsOrder: true },
};

function href(ctx: AssistantContext | null, patch: { thema?: Topic; auftrag?: string | null }, current: { thema: Topic }) {
  const query = new URLSearchParams();
  const orderId = patch.auftrag === undefined ? ctx?.order?.id : patch.auftrag;
  if (orderId) query.set("auftrag", orderId);
  else if (ctx) query.set("kunde", ctx.company.id);
  query.set("thema", patch.thema ?? current.thema);
  return `/assistent?${query.toString()}`;
}

/**
 * Assistent: beantwortet feste Fragen zu einem Kunden oder Auftrag aus den vorhandenen
 * Vorgängen – nach Regeln, mit denselben Zugriffsfiltern wie die Akten und mit Quelle je Zeile.
 * Er legt nichts an, außer ein Mensch übernimmt einen Vorschlag.
 */
export default async function AssistantPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  const sp = await searchParams;
  const orderId = param(sp, "auftrag") ?? null;
  const companyId = param(sp, "kunde") ?? null;
  const thema = paramOf(sp, "thema", TOPICS, "versprechen");
  const day = today();

  if (!orderId && !companyId) {
    const orders = await db.order.findMany({
      where: { AND: [{ status: { in: ["PREPARING", "ACTIVE", "PAUSED"] } }, orderScope(user)] },
      orderBy: [{ updatedAt: "desc" }],
      take: 30,
      select: { id: true, number: true, title: true, status: true, company: { select: { id: true, name: true } } },
    });
    return (
      <div>
        <PageHeader eyebrow="Assistent" title="Wozu möchten Sie etwas wissen?" description="Der Assistent stellt aus den Vorgängen eines Kunden zusammen, was versprochen, entschieden und offen ist – jede Zeile mit ihrer Quelle. Er arbeitet nach festen Regeln und legt nichts von selbst an." />
        {orders.length === 0 ? (
          <EmptyState icon="folder" title="Kein laufender Auftrag sichtbar" action={<Link href="/auftraege" className="btn btn-secondary btn-sm">Aufträge öffnen</Link>}>
            Der Assistent arbeitet im Zusammenhang eines Auftrags oder Kunden. Öffnen Sie eine Akte und wählen Sie dort „Assistent“.
          </EmptyState>
        ) : (
          <section aria-label="Laufende Aufträge">
            <h2 className="label">Laufende Aufträge</h2>
            <ul className="mt-2 divide-y divide-line border-y border-line">
              {orders.map((o) => (
                <li key={o.id} className="grid gap-x-6 gap-y-1 py-2.5 sm:grid-cols-[7.5rem_minmax(0,1fr)_auto] sm:items-baseline">
                  <span className="num text-sm text-ink-mute">{o.number}</span>
                  <span className="min-w-0">
                    <Link href={`/assistent?auftrag=${o.id}`} className="text-base font-medium text-ink hover:underline [overflow-wrap:anywhere]">
                      {o.title}
                    </Link>
                    <span className="block text-sm text-ink-mute [overflow-wrap:anywhere]">{o.company.name}</span>
                  </span>
                  <span className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                    <Link href={`/assistent?auftrag=${o.id}&thema=versprechen`} className="link">
                      Versprochenes
                    </Link>
                    <Link href={`/assistent?auftrag=${o.id}&thema=gespraech`} className="link">
                      Gespräch vorbereiten
                    </Link>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    );
  }

  const ctx = await resolveContext(user, { orderId, companyId });
  if (!ctx) notFound();
  const topic = TOPIC_LABEL[thema];
  const showAmounts = seesAmounts(user);
  const configured = assistantConfigured();
  const settingsHref = hasPermission(user, "settings.integrations") ? "/einstellungen/integrationen" : null;
  const order = ctx.order;
  const needsOrder = topic.needsOrder && !order;

  return (
    <div>
      <PageHeader
        eyebrow="Assistent"
        title={ctx.company.name}
        description={order ? `${order.number} · ${order.title}` : ctx.orders.length === 0 ? "Für Sie ist kein Auftrag dieses Kunden sichtbar." : `Alle ${ctx.orders.length === 1 ? "Vorgänge zum einen sichtbaren Auftrag" : `${ctx.orders.length} sichtbaren Aufträge`} dieses Kunden`}
        actions={
          <>
            {order && (
              <Link href={`/auftraege/${order.id}`} className="btn btn-quiet btn-sm">
                <Icon name="arrow-left" size={12} /> Zum Auftrag
              </Link>
            )}
            <Link href={`/kunden/${ctx.company.id}`} className="btn btn-quiet btn-sm">
              <Icon name="building" size={13} /> Kundenakte
            </Link>
          </>
        }
      />

      {(ctx.orders.length > 1 || (order && ctx.orders.length > 0)) && (
        <nav aria-label="Bezug" className="-mt-2 mb-5 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
          <span className="label">Bezug</span>
          <Link href={href(ctx, { auftrag: null }, { thema })} aria-current={!order ? "true" : undefined} className={!order ? "font-semibold text-ink" : "link"}>
            Ganzer Kunde
          </Link>
          {ctx.orders.map((o) => (
            <Link key={o.id} href={href(ctx, { auftrag: o.id }, { thema })} aria-current={order?.id === o.id ? "true" : undefined} className={`num ${order?.id === o.id ? "font-semibold text-ink" : "link"}`} title={o.title}>
              {o.number}
            </Link>
          ))}
        </nav>
      )}

      <div className="grid gap-x-10 gap-y-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
        <nav aria-label="Fragen an den Assistenten" className="lg:border-r lg:border-line lg:pr-6">
          <ul className="flex flex-col">
            {TOPICS.map((key) => {
              const active = key === thema;
              return (
                <li key={key}>
                  <Link href={href(ctx, { thema: key }, { thema })} aria-current={active ? "page" : undefined} className={`block border-l-2 py-2 pl-3 pr-1 ${active ? "border-cobalt" : "border-transparent hover:border-line-strong"}`}>
                    <span className={`block text-base ${active ? "font-semibold text-ink" : "text-ink-soft"}`}>{TOPIC_LABEL[key].label}</span>
                    <span className="block text-sm text-ink-mute">{TOPIC_LABEL[key].hint}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="min-w-0">
          {needsOrder ? (
            <OrderChoice ctx={ctx} thema={thema} />
          ) : thema === "versprechen" ? (
            <Promises user={user} day={day} ctx={ctx} showAmounts={showAmounts} configured={configured} settingsHref={settingsHref} />
          ) : thema === "gespraech" ? (
            <Briefing user={user} day={day} ctx={ctx} showAmounts={showAmounts} configured={configured} settingsHref={settingsHref} />
          ) : thema === "start" ? (
            <Start user={user} orderId={order!.id} />
          ) : thema === "notizen" ? (
            <div>
              <h2 className="text-lg">Aus Gesprächsnotizen Entwürfe machen</h2>
              <p className="mb-5 mt-1 max-w-2xl text-sm text-ink-mute">Fügen Sie Ihre Notizen ein. Der Assistent schlägt Aufgaben und mögliche Nachträge vor; Sie übernehmen, ändern oder verwerfen jeden Vorschlag einzeln.</p>
              {order!.status === "COMPLETED" || order!.status === "CANCELLED" ? (
                <p className="notice text-sm">Der Auftrag ist abgeschlossen. Aufgaben und Nachträge lassen sich hier nicht mehr anlegen.</p>
              ) : (
                <NotesWorkbench key={order!.id} orderId={order!.id} orderLabel={order!.number} suggest={suggestFromNotesAction} adopt={adoptSuggestionAction} canTask={hasPermission(user, "tasks.manage")} canChange={hasPermission(user, "orders.manage")} />
              )}
            </div>
          ) : (
            <Closing user={user} orderId={order!.id} />
          )}
        </div>
      </div>
    </div>
  );
}

async function Promises({ user, day, ctx, showAmounts, configured, settingsHref }: { user: SessionUser; day: Date; ctx: AssistantContext; showAmounts: boolean; configured: boolean; settingsHref: string | null }) {
  const digest = await customerPromises(user, ctx, day);
  const open = digest.groups.find((g) => g.key === "zusagen-offen")!.entries;
  const overdue = open.filter((e) => e.tone === "bad").length;
  return (
    <div>
      <h2 className="text-lg">Was haben wir {ctx.order ? "in diesem Auftrag" : "diesem Kunden"} versprochen?</h2>
      <p className="mb-5 mt-1 max-w-2xl text-sm text-ink-mute">
        {open.length === 0 ? "Keine offene Zusage." : `${open.length} offene Zusage${open.length === 1 ? "" : "n"}${overdue ? `, davon ${overdue} überfällig` : ""}.`} Stand {formatDay(day)}. Jede Zeile führt zu dem Vorgang, in dem sie steht.
        {!showAmounts && " Beträge sind ausgelassen."}
      </p>
      <div className="space-y-6">
        {digest.groups.map((group) => (
          <EntryGroupList key={group.key} group={group} showAmounts={showAmounts} />
        ))}
        <AiSummary configured={configured} action={summarizeAction} topic="versprechen" orderId={ctx.order?.id} companyId={ctx.company.id} settingsHref={settingsHref} />
      </div>
    </div>
  );
}

async function Briefing({ user, day, ctx, showAmounts, configured, settingsHref }: { user: SessionUser; day: Date; ctx: AssistantContext; showAmounts: boolean; configured: boolean; settingsHref: string | null }) {
  const briefing = await meetingBriefing(user, ctx, day);
  return (
    <div>
      <h2 className="text-lg">Vorbereitung für das Kundengespräch</h2>
      <p className="mb-4 mt-1 max-w-2xl text-sm text-ink-mute">Ergebnisse und Entscheidungen {briefing.sinceLabel}; offene Punkte unabhängig vom Datum.</p>
      <div className="mb-6 rounded-md border border-line bg-sheet">
        <div className="grid gap-x-6 gap-y-2 border-l-[3px] border-cobalt px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
          {briefing.next ? (
            <>
              <div className="min-w-0">
                <p className="label">Nächstes Gespräch</p>
                <p className="mt-0.5 text-md font-medium text-ink [overflow-wrap:anywhere]">{briefing.next.title}</p>
                <p className="text-sm text-ink-mute">
                  <span className="num">
                    {formatDayWeekday(briefing.next.day)}, {briefing.next.time}
                  </span>{" "}
                  · {relativeDay(briefing.next.day, day)}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Link href={`/kalender/termin/${briefing.next.id}`} className="btn btn-secondary btn-sm">
                  Termin öffnen
                </Link>
                <Link href={`/kalender/termin/${briefing.next.id}/fuehren`} className="btn btn-primary btn-sm">
                  Besprechung führen
                </Link>
              </div>
            </>
          ) : (
            <>
              <div className="min-w-0">
                <p className="label">Nächstes Gespräch</p>
                <p className="mt-0.5 text-md text-ink">Es ist keine Besprechung geplant.</p>
              </div>
              <Link href="/kalender" className="btn btn-secondary btn-sm">
                <Icon name="calendar" size={13} /> Im Kalender planen
              </Link>
            </>
          )}
        </div>
      </div>
      <div className="space-y-6">
        {briefing.groups.map((group) => (
          <EntryGroupList key={group.key} group={group} showAmounts={showAmounts} />
        ))}
        <AiSummary configured={configured} action={summarizeAction} topic="gespraech" orderId={ctx.order?.id} companyId={ctx.company.id} settingsHref={settingsHref} />
      </div>
    </div>
  );
}

async function Start({ user, orderId }: { user: SessionUser; orderId: string }) {
  const check = await startCheck(user, orderId);
  if (!check) notFound();
  const openTotal = check.points.filter((p) => !p.ok).length;
  const areas = (Object.keys(CHECK_AREAS) as CheckArea[]).filter((a) => a !== "zahlungsplan" || check.financeChecked);
  return (
    <div>
      <h2 className="text-lg">Ist der Auftrag startklar?</h2>
      <p className="mb-5 mt-1 max-w-2xl text-sm text-ink-mute">
        {openTotal === 0 ? "Die Prüfung findet keinen offenen Punkt." : `${openTotal} ${openTotal === 1 ? "Punkt ist" : "Punkte sind"} offen.`}{" "}
        {check.order.status === "PREPARING" ? "Der Auftrag ist in Vorbereitung – gestartet wird er in der Auftragsakte." : `Der Auftrag ist bereits „${ORDER_STATUS[check.order.status]?.label ?? check.order.status}“; die Prüfung zeigt, was nachzuholen wäre.`} Die Prüfung ändert nichts.
      </p>
      <div className="space-y-6">
        {areas.map((area) => {
          const points = check.points.filter((p) => p.area === area);
          return (
            <section key={area} aria-labelledby={`pruefung-${area}`} className="border-t border-line pt-4">
              <h3 id={`pruefung-${area}`} className="flex flex-wrap items-baseline gap-x-3 text-md">
                {CHECK_AREAS[area]}
                {check.open[area] > 0 ? <State tone="warn">{check.open[area]} offen</State> : <span className="text-sm font-normal text-ink-mute">nichts offen</span>}
              </h3>
              {points.length === 0 ? (
                <p className="mt-1.5 text-sm text-ink-mute">Hierzu gibt es in diesem Auftrag nichts zu prüfen.</p>
              ) : (
                <ul className="mt-2 divide-y divide-line">
                  {[...points].sort((a, b) => Number(a.ok) - Number(b.ok)).map((p) => (
                    <li key={p.key} className="grid grid-cols-[1.1rem_minmax(0,1fr)] gap-x-2.5 gap-y-1 py-2.5 sm:grid-cols-[1.1rem_minmax(0,1fr)_minmax(0,13rem)]">
                      <span className={`pt-1 ${p.ok ? "text-green" : "text-amber"}`}>
                        <Icon name={p.ok ? "check" : "alert"} size={13} />
                        <span className="sr-only">{p.ok ? "In Ordnung" : "Offen"}</span>
                      </span>
                      <div className="min-w-0">
                        <p className={`text-base [overflow-wrap:anywhere] ${p.ok ? "text-ink-soft" : "font-medium text-ink"}`}>{p.text}</p>
                        {p.detail && <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">{p.detail}</p>}
                      </div>
                      <p className="col-start-2 min-w-0 sm:col-start-3 sm:text-right">
                        <SourceLink href={p.href} label={p.hrefLabel} />
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
        {!check.financeChecked && (
          <section className="border-t border-line pt-4">
            <h3 className="text-md">Zahlungsplan</h3>
            <p className="mt-1.5 max-w-2xl text-sm text-ink-mute">Nicht geprüft: Den Zahlungsplan sieht und prüft nur, wer Finanzen ansehen darf.</p>
          </section>
        )}
      </div>
    </div>
  );
}

async function Closing({ user, orderId }: { user: SessionUser; orderId: string }) {
  const hints = await closingHints(user, orderId);
  if (!hints) notFound();
  const repeated = hints.templates.reduce((sum, t) => sum + t.repeated.length, 0);
  return (
    <div>
      <h2 className="text-lg">Was fehlt in der Vorlage?</h2>
      <p className="mb-5 mt-1 max-w-2xl text-sm text-ink-mute">
        Aufgaben, die in diesem Auftrag von Hand ergänzt wurden und in der Vorlage nicht stehen. Kam dieselbe Aufgabe auch in anderen Aufträgen dazu, gehört sie vermutlich in die Vorlage.{" "}
        {repeated === 0 ? "Aktuell gibt es keinen wiederholten Fall." : `${repeated} Aufgabe${repeated === 1 ? " wurde" : "n wurden"} wiederholt ergänzt.`}
      </p>
      {hints.templates.length === 0 ? (
        <EmptyState icon="layers" title="Dieser Auftrag wurde ohne Vorlage angelegt" action={<Link href={`/auftraege/${hints.order.id}/abschluss`} className="btn btn-secondary btn-sm">Abschluss des Auftrags öffnen</Link>}>
          Ohne Vorlage gibt es nichts zu vergleichen. Den Rückblick halten Sie im Abschluss des Auftrags fest.
        </EmptyState>
      ) : (
        <div className="space-y-6">
          {hints.templates.map((t) => (
            <section key={`${t.templateId}-${t.versionNo}`} className="border-t border-line pt-4">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h3 className="text-md [overflow-wrap:anywhere]">
                  {t.templateName} <span className="num text-sm font-normal text-ink-mute">Fassung {t.versionNo}</span>
                </h3>
                {hints.canEditTemplates ? <SourceLink href={t.href} label="Vorschläge in der Vorlage prüfen" /> : <span className="text-sm text-ink-mute">Vorlagen ändert, wer Vorlagen bearbeiten darf.</span>}
              </div>
              <p className="mt-0.5 text-sm text-ink-mute">
                Verglichen mit <span className="num">{t.compared}</span> {t.compared === 1 ? "anderem Auftrag" : "anderen Aufträgen"} dieser Vorlage, die Sie sehen dürfen.
              </p>
              {t.repeated.length === 0 && t.single.length === 0 ? (
                <p className="mt-2 text-sm text-ink-soft">In diesem Auftrag wurde keine Aufgabe ergänzt, die in der Vorlage fehlt.</p>
              ) : (
                <>
                  {t.repeated.length > 0 && (
                    <>
                      <p className="label mt-3">Wiederholt ergänzt – Vorschlag für die Vorlage</p>
                      <ul className="mt-1 divide-y divide-line">
                        {t.repeated.map((hint) => (
                          <li key={hint.title} className="grid gap-x-5 gap-y-0.5 py-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                            <span className="text-base text-ink [overflow-wrap:anywhere]">{hint.title}</span>
                            <span className="flex flex-wrap gap-x-2 text-sm text-ink-mute">
                              auch in
                              {hint.others.map((o) => (
                                <Link key={o.id} href={`/auftraege/${o.id}/aufgaben`} className="link num">
                                  {o.number}
                                </Link>
                              ))}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                  {t.single.length > 0 && (
                    <>
                      <p className="label mt-3">Bisher nur hier ergänzt</p>
                      <ul className="mt-1 text-base text-ink-soft">
                        {t.single.map((title) => (
                          <li key={title} className="py-0.5 [overflow-wrap:anywhere]">
                            {title}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </>
              )}
            </section>
          ))}
          <p className="border-t border-line pt-4 text-sm text-ink-mute">
            Eine Rückmeldung zur Vorlage halten Sie im{" "}
            <Link href={`/auftraege/${hints.order.id}/abschluss`} className="link">
              Abschluss des Auftrags
            </Link>{" "}
            fest. In die Vorlage kommt ein Vorschlag erst, wenn ihn jemand dort in den Entwurf übernimmt und veröffentlicht.
          </p>
        </div>
      )}
    </div>
  );
}

function OrderChoice({ ctx, thema }: { ctx: AssistantContext; thema: Topic }) {
  if (ctx.orders.length === 0) {
    return (
      <EmptyState icon="folder" title="Kein Auftrag sichtbar">
        Diese Frage bezieht sich auf einen Auftrag. Für diesen Kunden ist für Sie keiner freigeschaltet.
      </EmptyState>
    );
  }
  return (
    <div>
      <h2 className="text-lg">{TOPIC_LABEL[thema].label}</h2>
      <p className="mt-1 text-sm text-ink-mute">Diese Frage bezieht sich auf einen Auftrag. Bitte wählen Sie einen.</p>
      <ul className="mt-3 divide-y divide-line border-y border-line">
        {ctx.orders.map((o) => (
          <li key={o.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 py-2.5">
            <span className="num text-sm text-ink-mute">{o.number}</span>
            <Link href={`/assistent?auftrag=${o.id}&thema=${thema}`} className="min-w-0 text-base font-medium text-ink hover:underline [overflow-wrap:anywhere]">
              {o.title}
            </Link>
            <span className="text-sm text-ink-mute">{ORDER_STATUS[o.status]?.label ?? o.status}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
