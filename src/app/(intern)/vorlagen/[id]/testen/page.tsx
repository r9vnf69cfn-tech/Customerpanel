import Link from "next/link";
import { notFound } from "next/navigation";
import { EmptyState, Section } from "@/components/ui/page";
import { formatDayWeekday, isoDay, parseDay, today } from "@/lib/dates";
import { ACCESS_KIND } from "@/lib/labels";
import { requirePermission } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { TASK_ROLE_LABELS } from "@/server/template-types";
import { testTemplate } from "@/server/templates";
import { getTemplateState } from "../data";
import { BriefingPreview } from "./briefing-preview";

const hours = (minutes: number) => `${(minutes / 60).toLocaleString("de-DE", { maximumFractionDigits: 2 })} Std.`;

export default async function TemplateTestPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ leistung?: string; start?: string }> }) {
  await requirePermission("templates.manage");
  const { id } = await params;
  const query = await searchParams;
  const state = await getTemplateState(id);
  if (!state) notFound();
  const start = parseDay(query.start) ?? today();
  const [test, agency] = await Promise.all([testTemplate({ templateId: id, serviceId: query.leistung, startDate: start }), getAgency()]);
  if (!test) {
    return (
      <EmptyState icon="layers" title="Noch nicht testbar" action={<Link href="/einstellungen/leistungen" className="btn btn-secondary">Zum Leistungskatalog</Link>}>
        Getestet wird mit einer Leistung, der diese Vorlage zugeordnet ist. Ordnen Sie die Vorlage im Leistungskatalog einer Leistung zu.
      </EmptyState>
    );
  }
  const { plan } = test;
  const item = plan.items[0];
  const def = item.definition;
  const role = new Map(def.tasks.map((t) => [t.key, t.role]));
  const taskTitle = new Map(item.tasks.map((t) => [t.key, t.title]));
  const materialTitle = new Map(def.materials.map((m) => [m.key, m.title]));
  const total = item.tasks.reduce((sum, t) => sum + (t.estimateMinutes ?? 0), 0);
  return (
    <div>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
        <p className="max-w-2xl text-sm text-ink-soft">
          Das entstünde, wenn heute ein Auftrag über „{test.service.name}“ mit {test.version.draft ? `dem Entwurf (Fassung ${test.version.versionNo})` : `der veröffentlichten Fassung ${test.version.versionNo}`} angelegt würde. Angelegt wird hier nichts.
          {!test.version.draft && " Es gibt derzeit keinen Entwurf."}
        </p>
        <form method="get" className="flex flex-wrap items-end gap-3">
          {state.services.length > 1 && (
            <label className="block">
              <span className="mb-1 block text-sm font-medium text-ink-soft">Leistung</span>
              <select name="leistung" className="input input-sm" defaultValue={test.service.id}>
                {state.services.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-ink-soft">Auftragsstart</span>
            <input type="date" name="start" className="input input-sm" defaultValue={isoDay(start)} />
          </label>
          <button type="submit" className="btn btn-secondary btn-sm">
            Neu berechnen
          </button>
        </form>
      </div>
      {plan.warnings.length > 0 && (
        <ul className="notice notice-warn mb-6 flex-col">
          {plan.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}

      <div className="grid gap-x-10 gap-y-10 xl:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
        <Section title="Briefing im Kundenportal" description={`${plan.briefing.questionCount} Fragen – so füllt der Kunde sie aus.`}>
          {plan.briefing.questionCount === 0 ? (
            <p className="border-y border-line py-4 text-sm text-ink-mute">Diese Fassung stellt keine Fragen; es entsteht kein Briefing.</p>
          ) : (
            <BriefingPreview key={`${test.version.versionNo}:${state.draft?.lockVersion ?? 0}`} sections={plan.briefing.sections} intro={agency.portalTexts.briefingIntro} />
          )}
        </Section>

        <div className="min-w-0 space-y-9">
          <Section title="Meilensteine" description={plan.targetDate ? `Zieltermin: ${formatDayWeekday(plan.targetDate)}` : undefined}>
            {item.milestones.length === 0 ? (
              <p className="border-y border-line py-3 text-sm text-ink-mute">Keine Meilensteine.</p>
            ) : (
              <ol className="border-b border-line text-sm">
                {item.milestones.map((m) => (
                  <li key={m.key} className="flex items-baseline justify-between gap-4 border-t border-line py-1.5">
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {m.title}
                      {!m.customerVisible && <span className="text-ink-faint"> · intern</span>}
                    </span>
                    <span className="num flex-none text-ink-soft">{formatDayWeekday(m.date)}</span>
                  </li>
                ))}
              </ol>
            )}
          </Section>

          <Section title="Aufgaben" description={item.tasks.length ? `${item.tasks.length} Aufgaben${total ? `, zusammen ${hours(total)}` : ""}` : undefined}>
            {item.tasks.length === 0 ? (
              <p className="border-y border-line py-3 text-sm text-ink-mute">Es entstehen keine Aufgaben.</p>
            ) : (
              <ul className="border-b border-line text-sm">
                {item.tasks.map((t) => {
                  const waits = [
                    ...t.dependsOn.map((k) => `nach „${taskTitle.get(k) ?? k}“`),
                    ...t.blockedByMaterial.map((k) => `Material „${materialTitle.get(k) ?? k}“`),
                    ...t.blockedByAccess.map((k) => `Zugang ${ACCESS_KIND[k] ?? k}`),
                    ...(t.needsBriefing ? ["Briefing"] : []),
                  ];
                  return (
                    <li key={t.key} className="grid gap-x-4 border-t border-line py-2 sm:grid-cols-[6.5rem_minmax(0,1fr)_auto]">
                      <span className="num text-ink-soft">{formatDayWeekday(t.dueDate)}</span>
                      <div className="min-w-0">
                        <p className="[overflow-wrap:anywhere]">{t.title}</p>
                        <p className="text-ink-mute [overflow-wrap:anywhere]">
                          {TASK_ROLE_LABELS[role.get(t.key) ?? "UNASSIGNED"]}
                          {waits.length > 0 && ` · wartet auf: ${waits.join(", ")}`}
                          {t.checklist.length > 0 && ` · ${t.checklist.length} Prüfpunkte`}
                        </p>
                      </div>
                      <span className="num text-ink-soft sm:text-right">{t.estimateMinutes ? hours(t.estimateMinutes) : "–"}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>

          <div className="grid gap-x-10 gap-y-9 md:grid-cols-2">
            <Section title="Material vom Kunden">
              {plan.materials.length === 0 ? (
                <p className="border-y border-line py-3 text-sm text-ink-mute">Es wird kein Material angefordert.</p>
              ) : (
                <ul className="border-b border-line text-sm">
                  {plan.materials.map((m) => (
                    <li key={m.uid} className="border-t border-line py-1.5">
                      <p className="[overflow-wrap:anywhere]">
                        {m.title}
                        {!m.required && <span className="text-ink-faint"> · freiwillig</span>}
                      </p>
                      <p className="text-ink-mute">
                        bis <span className="num">{formatDayWeekday(m.neededBy)}</span>
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </Section>
            <Section title="Zugänge">
              {plan.access.length === 0 ? (
                <p className="border-y border-line py-3 text-sm text-ink-mute">Es werden keine Zugänge angefordert.</p>
              ) : (
                <ul className="border-b border-line text-sm">
                  {plan.access.map((a) => (
                    <li key={a.kind} className="border-t border-line py-1.5 [overflow-wrap:anywhere]">
                      {a.label}
                      <span className="text-ink-mute"> · {ACCESS_KIND[a.kind] ?? a.kind}{a.required ? "" : " · freiwillig"}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          </div>

          <Section title="Freigabe und Prüflisten">
            <dl className="border-b border-line text-sm">
              <div className="flex justify-between gap-4 border-t border-line py-1.5">
                <dt className="text-ink-mute">Enthaltene Korrekturrunden</dt>
                <dd className="num">{item.includedRevisions}</dd>
              </div>
              <div className="flex justify-between gap-4 border-t border-line py-1.5">
                <dt className="text-ink-mute">Freigabe durch</dt>
                <dd className="text-right">{def.approval.approver === "PRIMARY" ? "Hauptansprechpartner" : "Kontakte mit Freigabebefugnis"}</dd>
              </div>
              {def.checklists.map((c) => (
                <div key={c.key} className="flex justify-between gap-4 border-t border-line py-1.5">
                  <dt className="min-w-0 text-ink-mute [overflow-wrap:anywhere]">{c.title}</dt>
                  <dd className="num flex-none">{c.items.length} Punkte</dd>
                </div>
              ))}
            </dl>
          </Section>
        </div>
      </div>
    </div>
  );
}
