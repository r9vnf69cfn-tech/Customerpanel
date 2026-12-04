import Link from "next/link";
import { FilterBar, FilterCheck, FilterReset, FilterSelect } from "@/components/ui/filter-bar";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Pagination } from "@/components/ui/page";
import { redactText } from "@/lib/activity-view";
import { addDays, clock, formatDay, formatDayLong, isoDay, relativeDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { ACTIVITY_TYPE } from "@/lib/labels";
import { hrefWith, param, paramOf, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { isPublishableActivity } from "@/server/activity";
import { loadOrderFile } from "../data";
import { AnchorFocus } from "../material/anchor-focus";
import { completeCommitmentAction, publishEntryAction, unpublishEntryAction } from "./actions";
import { HISTORY_KINDS, HISTORY_PAGE_SIZE, loadHistory, loadHistoryPeople, type HistoryItem, type HistoryPage, type MailGroup } from "./data";
import { EntryDialog } from "./entry-form";

const KIND_LABEL: Record<(typeof HISTORY_KINDS)[number], string> = {
  NOTE: "Notizen",
  CALL: "Telefonate",
  EMAIL: "E-Mails",
  MEETING: "Besprechungen",
  DECISION: "Entscheidungen",
  COMMITMENT: "Zusagen",
  CUSTOMER_REQUEST: "Kundenwünsche",
  FILE: "Dateien",
  STATUS: "Zustände",
};

const ROW = "scroll-mt-28 grid grid-cols-[2.75rem_minmax(0,1fr)] gap-x-3 border-b border-line py-2.5 last:border-b-0 sm:grid-cols-[2.75rem_7.5rem_minmax(0,1fr)] data-[hash-target]:bg-cobalt-wash/50 data-[hash-target]:outline data-[hash-target]:outline-1 data-[hash-target]:-outline-offset-1 data-[hash-target]:outline-cobalt-line";

/** Leiser Textverweis für die Sichtbarkeit – sie steht an vielen Zeilen und soll nicht dominieren. */
const QUIET_LINK = "text-ink-mute underline decoration-line-strong underline-offset-2 hover:text-ink";

/** Versandstand einer Nachricht in Worten – im Testbetrieb ausdrücklich „nicht versendet“. */
function delivery(mail: MailGroup): { text: string; bad: boolean } {
  const states = new Set(mail.recipients.map((r) => r.status));
  if (states.has("FAILED")) return { text: states.size === 1 ? "Versand fehlgeschlagen" : "Versand teilweise fehlgeschlagen", bad: true };
  if (states.size === 1 && states.has("TEST_CAPTURED")) return { text: "Testbetrieb – im Testpostfach abgelegt, nicht versendet", bad: false };
  if (states.size === 1 && states.has("SENT")) return { text: "gesendet", bad: false };
  if (states.has("QUEUED") || states.has("SENDING")) return { text: "wartet auf den Versand", bad: false };
  return { text: "teils gesendet, teils im Testpostfach", bad: false };
}

/** Text eines Eintrags. Lange Texte (Protokolle, Zusammenfassungen) zeigen zuerst den Anfang. */
function EntryBody({ text }: { text: string }) {
  const body = "prose-plain whitespace-pre-wrap text-sm text-ink-soft [overflow-wrap:anywhere]";
  if (text.length <= 420 && text.split("\n").length <= 6) return <p className={`${body} mt-0.5`}>{text}</p>;
  return (
    <details className="group mt-0.5">
      <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        <span className={`${body} line-clamp-3 group-open:hidden`}>{text}</span>
        <span className="mt-0.5 inline-flex items-center gap-1 text-sm text-ink-mute hover:text-ink">
          <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
          <span className="underline decoration-line-strong underline-offset-2 group-open:hidden">Ganzen Text lesen</span>
          <span className="hidden underline decoration-line-strong underline-offset-2 group-open:inline">Text einklappen</span>
        </span>
      </summary>
      <p className={`${body} mt-1`}>{text}</p>
    </details>
  );
}

function MailBlock({ mail, sender }: { mail: MailGroup; sender: string | null }) {
  const state = delivery(mail);
  return (
    <div className="mt-0.5 text-sm">
      <p className="text-ink-soft [overflow-wrap:anywhere]">
        An: {mail.recipients.map((r) => r.name ?? r.email).join(", ")}
        {sender ? <span className="text-ink-mute"> · ausgelöst von {sender}</span> : null}
      </p>
      <p className={state.bad ? "font-medium text-red" : "text-ink-mute"}>{state.text}</p>
      {mail.bodyHidden ? (
        <p className="mt-0.5 text-ink-mute">Der Text nennt Beträge und ist nur mit Finanzrecht lesbar.</p>
      ) : (
        mail.body && (
          <details className="group mt-1">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
              <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
              <span className="underline decoration-line-strong underline-offset-2">Nachricht lesen</span>
            </summary>
            <div className="mt-2 rounded-sm border border-line bg-sheet px-3 py-2">
              <p className="font-medium text-ink [overflow-wrap:anywhere]">{mail.subject}</p>
              <p className="prose-plain mt-1.5 whitespace-pre-wrap text-ink-soft [overflow-wrap:anywhere]">{mail.body}</p>
            </div>
          </details>
        )
      )}
    </div>
  );
}

function Entry({ item, data, orderId, perms, today }: { item: HistoryItem; data: HistoryPage; orderId: string; perms: { publish: boolean; manage: boolean; finance: boolean }; today: Date }) {
  const time = (
    <time dateTime={item.at.toISOString()} className="num pt-px text-sm text-ink-mute">
      {clock(item.at)}
    </time>
  );
  const kind = (label: string) => <span className="label col-start-2 pt-0.5 sm:col-start-auto">{label}</span>;

  if (item.kind === "mail") {
    return (
      <li id={item.key} className={ROW}>
        {time}
        {kind("E-Mail")}
        <div className="col-start-2 min-w-0 sm:col-start-auto">
          <p className="text-base text-ink [overflow-wrap:anywhere]">{item.mail.subject}</p>
          <MailBlock mail={item.mail} sender={item.mail.createdById ? (data.userName.get(item.mail.createdById) ?? null) : null} />
        </div>
      </li>
    );
  }

  if (item.kind === "inbound") {
    return (
      <li id={item.key} className={ROW}>
        {time}
        {kind("E-Mail erhalten")}
        <div className="col-start-2 min-w-0 sm:col-start-auto">
          <p className="text-base text-ink [overflow-wrap:anywhere]">{item.mail.subject}</p>
          <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">
            Von: {item.mail.fromName ? `${item.mail.fromName} (${item.mail.fromEmail})` : item.mail.fromEmail}
          </p>
          <details className="group mt-1 text-sm">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
              <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
              <span className="underline decoration-line-strong underline-offset-2">Nachricht lesen</span>
            </summary>
            <p className="prose-plain mt-2 whitespace-pre-wrap rounded-sm border border-line bg-sheet px-3 py-2 text-ink-soft [overflow-wrap:anywhere]">{item.mail.bodyText}</p>
          </details>
        </div>
      </li>
    );
  }

  const a = item.activity;
  const commitment = a.type === "COMMITMENT";
  const open = commitment && !a.doneAt;
  const overdue = open && !!a.dueDate && a.dueDate < today;
  const owner = a.ownerUserId ? (data.userName.get(a.ownerUserId) ?? null) : null;
  const doneBy = (a.meta as { erledigtVon?: string } | null)?.erledigtVon ?? null;
  const fields = { orderId, activityId: a.id };
  // Links in Bereiche ohne Zugriff sind beim Laden schon entfernt.
  const linkAllowed = !!a.linkUrl;
  const external = !!a.linkUrl?.startsWith("/api/");

  return (
    <li id={item.key} className={ROW}>
      {time}
      {kind(a.type === "EMAIL_OUT" ? "E-Mail" : (ACTIVITY_TYPE[a.type] ?? a.type))}
      <div className="col-start-2 min-w-0 sm:col-start-auto">
        <p className={`text-base [overflow-wrap:anywhere] ${commitment && a.doneAt ? "text-ink-soft" : "text-ink"}`}>{a.title}</p>
        {a.body && <EntryBody text={a.body} />}
        {item.bodyHidden && <p className="mt-0.5 text-sm text-ink-mute">Der Text nennt Beträge und ist nur mit Finanzrecht lesbar.</p>}
        {commitment && (
          <p className="mt-1 text-sm">
            {a.doneAt ? (
              <span className="inline-flex items-center gap-1 text-green">
                <Icon name="check" size={12} /> Erledigt am <span className="num">{formatDay(toDay(a.doneAt))}</span>
                {doneBy ? ` von ${doneBy}` : ""}
              </span>
            ) : (
              <span className={overdue ? "font-medium text-red" : "text-ink-soft"}>
                {a.dueDate ? (
                  <>
                    Zugesagt bis <span className="num">{formatDay(a.dueDate)}</span> ({relativeDay(a.dueDate, today)})
                  </>
                ) : (
                  "Ohne Termin"
                )}
                {owner ? ` · zuständig: ${owner}` : ""}
              </span>
            )}
          </p>
        )}
        {item.mail && (
          <div className="mt-1.5 border-l-2 border-line-strong pl-3">
            {a.type !== "EMAIL_OUT" && <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">E-Mail: {item.mail.subject}</p>}
            <MailBlock mail={item.mail} sender={null} />
          </div>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-mute">
          {a.authorLabel && <span>{a.authorLabel}</span>}
          {a.visibility === "CLIENT" && (
            <span className="inline-flex items-center gap-1 text-cobalt-deep">
              <Icon name="eye" size={12} /> Im Kundenportal sichtbar
            </span>
          )}
          {linkAllowed &&
            (external ? (
              <a href={a.linkUrl!} target="_blank" rel="noopener" className="link">
                {a.linkLabel ?? "Öffnen"}
              </a>
            ) : (
              <Link href={a.linkUrl!} className="link">
                {a.linkLabel ?? "Öffnen"}
              </Link>
            ))}
          {open && (
            <ActionButton action={completeCommitmentAction} fields={fields} className="btn btn-secondary btn-sm">
              <Icon name="check" size={12} /> Erledigt
            </ActionButton>
          )}
          {a.type === "CUSTOMER_REQUEST" && perms.manage && (
            <Link href={`/auftraege/${orderId}/umfang?nachtrag=neu&wunsch=${a.id}`} className="btn btn-secondary btn-sm">
              Als Nachtrag anlegen
            </Link>
          )}
          {perms.publish && a.visibility === "INTERNAL" && isPublishableActivity(a) && !item.masked && (
            <ActionButton action={publishEntryAction} fields={fields} className={QUIET_LINK} confirm={`„${a.title}“ für den Kunden sichtbar machen? Titel und Text erscheinen dann im Kundenportal dieses Auftrags.`}>
              Für den Kunden sichtbar machen
            </ActionButton>
          )}
          {/* Hinweise auf bereitgestellte Dateien folgen der Datei – ihre Sichtbarkeit ändert sich im Reiter „Dateien“. */}
          {perms.publish && a.visibility === "CLIENT" && !a.authorContactId && isPublishableActivity(a) && (
            <ActionButton action={unpublishEntryAction} fields={fields} className={QUIET_LINK} confirm={`„${a.title}“ wieder intern stellen? Der Kunde sieht den Eintrag dann nicht mehr.`}>
              Wieder intern stellen
            </ActionButton>
          )}
        </div>
      </div>
    </li>
  );
}

/**
 * Reiter „Verlauf“: Postfach und Aktivitätsverlauf des Auftrags in einer Zeitleiste –
 * Notizen, Telefonate, E-Mails, Entscheidungen, Zusagen, Kundenwünsche, Dateien, Zustände.
 */
export default async function OrderHistoryPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const raw = await searchParams;
  const { user, order, perms, today } = await loadOrderFile(id);
  const base = `/auftraege/${order.id}/verlauf`;

  const kind = paramOf(raw, "art", ["", ...HISTORY_KINDS] as const, "") || null;
  const person = param(raw, "person") ?? null;
  const clientOnly = param(raw, "sichtbar") === "1";
  const entryId = param(raw, "eintrag") ?? null;
  const pageRaw = Number(param(raw, "seite"));
  const page = Number.isInteger(pageRaw) && pageRaw > 0 ? pageRaw : null;

  const team = [...new Map([...(order.leadUser ? [order.leadUser] : []), ...order.members.filter((m) => m.user.active).map((m) => m.user)].map((u) => [u.id, { id: u.id, name: u.name }])).values()];
  const contacts = order.contacts.map((c) => ({ id: c.contact.id, name: `${c.contact.firstName} ${c.contact.lastName}` }));
  const rights = { finance: perms.finance, sales: hasPermission(user, "sales.view"), viewer: user };
  const [data, people, commitments] = await Promise.all([
    loadHistory(order.id, order.company.id, { kind, person: person && /^[uk]:/.test(person) ? person : null, clientOnly, page, entryId }, rights),
    loadHistoryPeople(order.id, order.company.id, team, contacts),
    db.activity.findMany({ where: { orderId: order.id, type: "COMMITMENT", doneAt: null }, orderBy: [{ dueDate: "asc" }, { occurredAt: "asc" }], take: 12, select: { id: true, title: true, dueDate: true, ownerUserId: true } }),
  ]);
  const ownerName = new Map(people.users.map((u) => [u.id, u.name]));

  const filtered = !!(kind || person || clientOnly);
  const href = (patch: Record<string, string | number | null>) => hrefWith(base, raw, patch);
  const days = new Map<string, HistoryItem[]>();
  for (const item of data.items) {
    const key = isoDay(toDay(item.at));
    days.set(key, [...(days.get(key) ?? []), item]);
  }
  const selfOnTeam = team.some((u) => u.id === user.id);
  const owners = selfOnTeam ? team : [{ id: user.id, name: user.name }, ...team];

  return (
    <div className="grid gap-x-10 gap-y-8 xl:grid-cols-[minmax(0,1fr)_19rem]">
      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <FilterBar label="Verlauf filtern">
            <FilterSelect name="art" label="Art" defaultValue={kind ?? ""} options={HISTORY_KINDS.map((value) => ({ value, label: KIND_LABEL[value] }))} allLabel="Alle Arten" />
            <FilterSelect
              name="person"
              label="Person"
              defaultValue={person ?? ""}
              options={[...people.users.map((u) => ({ value: `u:${u.id}`, label: u.name })), ...people.contacts.map((c) => ({ value: `k:${c.id}`, label: `${c.name} (Kunde)` }))]}
              allLabel="Alle Personen"
            />
            <FilterCheck name="sichtbar" label="Im Kundenportal sichtbar" defaultChecked={clientOnly} />
            <FilterReset href={base} active={filtered} />
          </FilterBar>
          <EntryDialog orderId={order.id} team={owners} selfId={user.id} defaultDue={isoDay(addDays(today, 2))} />
        </div>

        {data.entryMissing && (
          <p className="notice notice-info mb-3" role="status">
            <Icon name="info" className="mt-0.5 flex-none" />
            <span>
              Der gesuchte Eintrag steht nicht in dieser Auswahl.{" "}
              {filtered && (
                <Link href={`${base}?eintrag=${entryId}#eintrag-${entryId}`} className="link">
                  Ohne Filter zeigen
                </Link>
              )}
            </span>
          </p>
        )}

        <p className="mb-3 text-sm text-ink-mute">
          {plural(data.total, "Eintrag", "Einträge")}
          {filtered ? " in dieser Auswahl" : ""}
          {!perms.finance && " · Beträge sind ausgelassen"}
        </p>

        {data.items.length === 0 ? (
          filtered ? (
            <EmptyState icon="search" title="Kein Eintrag passt zu diesen Filtern." action={<Link href={base} className="btn btn-secondary btn-sm">Filter zurücksetzen</Link>} />
          ) : (
            <EmptyState icon="history" title="Zu diesem Auftrag ist noch nichts festgehalten.">
              Halten Sie Telefonate, Entscheidungen und Zusagen hier fest – mit „Eintrag schreiben“.
            </EmptyState>
          )
        ) : (
          <div className="space-y-5">
            {[...days.entries()].map(([dayKey, entries]) => (
              <section key={dayKey} aria-label={formatDayLong(toDay(entries[0].at))}>
                <h3 className="label border-b border-line pb-1.5">{formatDayLong(toDay(entries[0].at))}</h3>
                <ol>
                  {entries.map((item) => (
                    <Entry key={item.key} item={item} data={data} orderId={order.id} perms={{ publish: perms.publish, manage: perms.manage, finance: perms.finance }} today={today} />
                  ))}
                </ol>
              </section>
            ))}
          </div>
        )}
        <Pagination page={data.page} pageSize={HISTORY_PAGE_SIZE} total={data.total} hrefFor={(p) => href({ seite: p, eintrag: null })} />
      </div>

      <aside aria-label="Offene Zusagen" className="xl:sticky xl:top-28 xl:self-start">
        <h2 className="label border-b border-line-strong pb-1.5">Offene Zusagen</h2>
        {commitments.length === 0 ? (
          <p className="py-3 text-sm text-ink-mute">Keine offene Zusage. Was Sie dem Kunden zusagen, halten Sie als Eintrag der Art „Zusage“ fest – mit Termin und Zuständigem.</p>
        ) : (
          <ul>
            {commitments.map((c) => {
              const late = !!c.dueDate && c.dueDate < today;
              return (
                <li key={c.id} className="border-b border-line py-2.5">
                  <Link href={`${base}?eintrag=${c.id}#eintrag-${c.id}`} className="text-base text-ink hover:underline [overflow-wrap:anywhere]">
                    {redactText(user, c.title)}
                  </Link>
                  <p className={`mt-0.5 text-sm ${late ? "font-medium text-red" : "text-ink-mute"}`}>
                    {c.dueDate ? (
                      <>
                        bis <span className="num">{formatDay(c.dueDate)}</span> ({relativeDay(c.dueDate, today)})
                      </>
                    ) : (
                      "ohne Termin"
                    )}
                    {c.ownerUserId && ownerName.get(c.ownerUserId) ? <span className="font-normal text-ink-mute"> · {ownerName.get(c.ownerUserId)}</span> : null}
                  </p>
                  <div className="mt-1.5">
                    <ActionButton action={completeCommitmentAction} fields={{ orderId: order.id, activityId: c.id }} className="btn btn-secondary btn-sm">
                      <Icon name="check" size={12} /> Erledigt
                    </ActionButton>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </aside>
      <AnchorFocus pageParam="eintrag" prefix="eintrag-" />
    </div>
  );
}
