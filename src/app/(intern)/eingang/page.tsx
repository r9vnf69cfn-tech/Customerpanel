import type { Metadata } from "next";
import { FilterBar, FilterReset, FilterSelect } from "@/components/ui/filter-bar";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader, Pagination } from "@/components/ui/page";
import { redactText } from "@/lib/activity-view";
import { clock, formatDayLong, isoDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { requireStaff } from "@/lib/session";
import { NOTIFICATION_TYPE_LABELS } from "@/server/inbox";
import type { Prisma } from "@/generated/prisma/client";
import { markAllReadAction, markReadAction, markUnreadAction, openNotificationAction } from "./actions";

export const metadata: Metadata = { title: "Eingang" };

const PAGE_SIZE = 30;

export default async function InboxPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  const params = await searchParams;
  const state = param(params, "zustand") === "alle" ? "alle" : "ungelesen";
  const type = param(params, "art");
  const page = pageParam(params);

  const where: Prisma.NotificationWhereInput = { userId: user.id, ...(state === "ungelesen" ? { readAt: null } : {}), ...(type && type in NOTIFICATION_TYPE_LABELS ? { type } : {}) };
  const [total, unread, entries] = await Promise.all([
    db.notification.count({ where }),
    db.notification.count({ where: { userId: user.id, readAt: null } }),
    db.notification.findMany({ where, orderBy: { updatedAt: "desc" }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
  ]);

  const days = new Map<string, typeof entries>();
  for (const entry of entries) {
    const key = isoDay(toDay(entry.updatedAt));
    days.set(key, [...(days.get(key) ?? []), entry]);
  }

  return (
    <div className="max-w-4xl">
      <PageHeader
        title="Eingang"
        description="Zuweisungen, Antworten und Entscheidungen, die Sie betreffen. Mehrere Ereignisse zum selben Vorgang stehen in einer Zeile."
        actions={
          unread > 0 ? (
            <ActionButton action={markAllReadAction} className="btn btn-secondary">
              Alle {unread} als gelesen markieren
            </ActionButton>
          ) : undefined
        }
      />
      <p className="mb-4 text-sm">
        <a href="/eingang/e-mails" className="link">
          Eingegangene E-Mails zuordnen
        </a>
      </p>
      <div className="mb-4">
        <FilterBar label="Eingang filtern">
          <FilterSelect name="zustand" label="Zustand" defaultValue={state === "alle" ? "alle" : undefined} allLabel="Ungelesen" options={[{ value: "alle", label: "Alle Einträge" }]} />
          <FilterSelect name="art" label="Art" defaultValue={type} allLabel="Jede Art" options={Object.entries(NOTIFICATION_TYPE_LABELS).map(([value, label]) => ({ value, label }))} />
          <FilterReset href="/eingang" active={state === "alle" || !!type} />
        </FilterBar>
      </div>

      {entries.length === 0 ? (
        <EmptyState icon="inbox" title={state === "ungelesen" ? "Nichts Ungelesenes." : "Keine Einträge."}>
          {state === "ungelesen" ? "Neue Zuweisungen, Antworten von Kunden und Entscheidungen erscheinen hier. Über „Alle Einträge“ sehen Sie auch Gelesenes." : "Zu dieser Auswahl gibt es keine Einträge."}
        </EmptyState>
      ) : (
        <div className="space-y-6">
          {[...days.entries()].map(([key, list]) => (
            <section key={key} aria-label={formatDayLong(toDay(list[0].updatedAt))}>
              <h2 className="label border-b border-line-strong pb-1.5">{formatDayLong(toDay(list[0].updatedAt))}</h2>
              <ul>
                {list.map((entry) => {
                  const isUnread = !entry.readAt;
                  return (
                    <li key={entry.id} className="grid grid-cols-[0.75rem_minmax(0,1fr)_auto] items-start gap-x-3 border-b border-line py-2.5 sm:grid-cols-[0.75rem_6.5rem_minmax(0,1fr)_auto]">
                      <span className={`mt-[0.45rem] h-[7px] w-[7px] ${isUnread ? "bg-cobalt" : ""}`} aria-hidden="true" />
                      <span className="label hidden pt-0.5 sm:block">{NOTIFICATION_TYPE_LABELS[entry.type] ?? entry.type}</span>
                      <div className="min-w-0">
                        <ActionButton action={openNotificationAction} fields={{ id: entry.id }} className={`block w-full text-left text-base hover:underline [overflow-wrap:anywhere] ${isUnread ? "font-semibold text-ink" : "text-ink-soft"}`}>
                          {redactText(user, entry.title)}
                          {isUnread && <span className="sr-only"> (ungelesen)</span>}
                        </ActionButton>
                        {entry.body && <p className="prose-plain mt-0.5 line-clamp-2 text-sm text-ink-mute">{redactText(user, entry.body)}</p>}
                        <p className="mt-0.5 text-xs text-ink-mute">
                          <span className="sm:hidden">{NOTIFICATION_TYPE_LABELS[entry.type] ?? entry.type} · </span>
                          <span className="num">{clock(entry.updatedAt)}</span>
                          {entry.count > 1 && <span> · {entry.count} Ereignisse gebündelt</span>}
                        </p>
                      </div>
                      {isUnread ? (
                        <ActionButton action={markReadAction} fields={{ id: entry.id }} className="btn btn-quiet btn-icon btn-sm" ariaLabel={`Als gelesen markieren: ${entry.title}`} title="Als gelesen markieren">
                          <Icon name="check" size={14} />
                        </ActionButton>
                      ) : (
                        <ActionButton action={markUnreadAction} fields={{ id: entry.id }} className="btn btn-quiet btn-icon btn-sm" ariaLabel={`Als ungelesen markieren: ${entry.title}`} title="Als ungelesen markieren">
                          <Icon name="eye-off" size={14} />
                        </ActionButton>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith("/eingang", params, { seite: p === 1 ? null : p })} />
        </div>
      )}
    </div>
  );
}
