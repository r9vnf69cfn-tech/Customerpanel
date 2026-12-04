import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, State } from "@/components/ui/page";
import { formatInstant } from "@/lib/dates";
import { plural } from "@/lib/format";
import { CHECK_RESULT } from "@/lib/site-labels";
import { loadOrderFile } from "../../data";
import { addCheckAction, addStandardChecksAction, checkResultAction, releaseLaunchAction, removeCheckAction } from "../actions";
import { loadLaunch } from "../data";

export const metadata: Metadata = { title: "Launch-Prüfliste" };

/**
 * Launch-Prüfliste: je Punkt Ergebnis, verantwortliche Person und Zeitpunkt. Oben steht, ob der
 * Launch freigegeben werden kann – und wenn nicht, was genau fehlt.
 */
export default async function LaunchPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { order, perms } = await loadOrderFile(id);
  const data = await loadLaunch(order.id);
  const base = `/auftraege/${order.id}`;
  if (!data) {
    return (
      <EmptyState icon="globe" title="Dieser Auftrag enthält keine Website-Leistung" action={<Link href={`${base}/umfang`} className="btn btn-secondary">Umfang ansehen</Link>}>
        Die Launch-Prüfliste gehört zu einer vereinbarten Website-Leistung.
      </EmptyState>
    );
  }
  const { item, points, readiness, staff } = data;
  const canEdit = perms.tasks || perms.manage;
  const nameOf = new Map(staff.map((u) => [u.id, u.name]));
  const ids = { orderId: order.id, orderItemId: item.id };

  return (
    <div className="max-w-4xl">
      <Link href={`${base}/website`} className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={12} /> Website
      </Link>
      <h2 className="mb-5 mt-2 text-xl">Launch-Prüfliste</h2>

      <section aria-label="Stand der Freigabe" className="mb-8 border-y border-line-strong py-5">
        {readiness.release ? (
          <>
            <p className="statement">Der Launch ist freigegeben.</p>
            <p className="mt-1 text-sm text-ink-mute">
              <span className="num">{formatInstant(readiness.release.at)}</span>
              {readiness.release.by ? ` durch ${readiness.release.by}` : ""} · Wird ein Punkt wieder geöffnet, ist die Freigabe aufgehoben.
            </p>
            <p className="mt-3 text-sm">
              Als Nächstes: <Link href={`${base}/abschluss`} className="link">Übergabepaket im Abschluss des Auftrags</Link>
            </p>
          </>
        ) : readiness.total === 0 ? (
          <p className="statement">Für diese Leistung gibt es noch keine Prüfpunkte.</p>
        ) : readiness.ready ? (
          <>
            <p className="statement">Alle Punkte sind bestanden. Der Launch kann freigegeben werden.</p>
            <div className="mt-3">
              {perms.manage ? (
                <ActionButton action={releaseLaunchAction} fields={ids} className="btn btn-primary" confirm="Launch jetzt freigeben? Das Team wird benachrichtigt.">
                  Launch freigeben
                </ActionButton>
              ) : (
                <p className="text-sm text-ink-mute">Die Freigabe erteilt die Projektleitung.</p>
              )}
            </div>
          </>
        ) : (
          <>
            <p className="statement">
              Für die Freigabe {readiness.missing.length === 1 ? "fehlt noch ein Punkt" : `fehlen noch ${readiness.missing.length} Punkte`}.
            </p>
            <ul className="mt-2 space-y-0.5 text-sm text-ink-soft">
              {points
                .filter((p) => p.result === "OPEN" || p.result === "FAILED")
                .map((p) => (
                  <li key={p.id} className="flex items-baseline gap-2">
                    <span className={`flex-none text-xs font-medium ${p.result === "FAILED" ? "text-red" : "text-ink-mute"}`}>{p.result === "FAILED" ? "nicht bestanden" : "offen"}</span>
                    <a href={`#punkt-${p.id}`} className="min-w-0 [overflow-wrap:anywhere] hover:underline">
                      {p.title}
                    </a>
                  </li>
                ))}
            </ul>
            <p className="mt-3 text-sm text-ink-mute">„Launch freigeben“ erscheint hier, sobald jeder Punkt bestanden ist oder begründet entfällt.</p>
          </>
        )}
      </section>

      {readiness.missingStandard.length > 0 && (
        <div className="notice notice-info mb-6 flex flex-wrap items-center justify-between gap-3 text-sm">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            In dieser Liste fehlen übliche Punkte: {readiness.missingStandard.map((s) => s.title).join("; ")}.
          </span>
          {canEdit && (
            <ActionButton action={addStandardChecksAction} fields={ids} className="btn btn-secondary btn-sm">
              {plural(readiness.missingStandard.length, "Punkt", "Punkte")} ergänzen
            </ActionButton>
          )}
        </div>
      )}

      {points.length > 0 && (
        <>
          <div className="hidden grid-cols-[minmax(0,5fr)_9rem_minmax(0,3fr)_minmax(0,3fr)] gap-x-4 border-b border-line-strong pb-1.5 md:grid">
            <span className="label">Prüfpunkt</span>
            <span className="label">Ergebnis</span>
            <span className="label">Verantwortlich</span>
            <span className="label">Geprüft</span>
          </div>
          <ul>
            {points.map((p) => {
              const result = CHECK_RESULT[p.result] ?? CHECK_RESULT.OPEN;
              const responsible = p.responsibleId ? nameOf.get(p.responsibleId) : null;
              const keep = { orderId: order.id, itemId: p.id, note: p.note, responsibleId: p.responsibleId };
              return (
                <li key={p.id} id={`punkt-${p.id}`} className="scroll-mt-4 border-b border-line py-3">
                  <div className="grid gap-x-4 gap-y-1 md:grid-cols-[minmax(0,5fr)_9rem_minmax(0,3fr)_minmax(0,3fr)] md:items-baseline">
                    <div className="min-w-0">
                      <p className="font-medium text-ink [overflow-wrap:anywhere]">{p.title}</p>
                      {p.note && <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">{p.note}</p>}
                    </div>
                    <div className="text-sm">
                      <State tone={result.tone}>{result.label}</State>
                    </div>
                    <p className="min-w-0 text-sm text-ink-soft [overflow-wrap:anywhere]">
                      <span className="text-ink-mute md:hidden">Verantwortlich: </span>
                      {responsible ?? <span className="text-ink-mute">niemand</span>}
                    </p>
                    <p className="min-w-0 text-sm text-ink-mute [overflow-wrap:anywhere]">
                      {p.checkedAt ? (
                        <>
                          <span className="num">{formatInstant(p.checkedAt)}</span>
                          {p.checkedByLabel ? ` · ${p.checkedByLabel}` : ""}
                        </>
                      ) : (
                        "–"
                      )}
                    </p>
                  </div>
                  {canEdit && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {p.result !== "PASSED" && (
                        <ActionButton action={checkResultAction} fields={{ ...keep, result: "PASSED" }} className="btn btn-ok btn-sm">
                          Bestanden
                        </ActionButton>
                      )}
                      <Dialog trigger="Ergebnis festhalten" triggerClassName="btn btn-secondary btn-sm" title={p.title}>
                        <ActionForm action={checkResultAction} className="grid gap-4">
                          <input type="hidden" name="orderId" value={order.id} />
                          <input type="hidden" name="itemId" value={p.id} />
                          <SelectField label="Ergebnis" name="result" defaultValue={p.result} data-autofocus>
                            {Object.entries(CHECK_RESULT).map(([value, r]) => (
                              <option key={value} value={value}>{r.label}</option>
                            ))}
                          </SelectField>
                          <TextArea label="Notiz" name="note" rows={3} maxLength={600} defaultValue={p.note} hint="Pflicht bei „Nicht bestanden“ und „Entfällt“." />
                          <SelectField label="Verantwortlich" name="responsibleId" defaultValue={p.responsibleId ?? ""}>
                            <option value="">Niemand</option>
                            {staff.map((u) => (
                              <option key={u.id} value={u.id}>{u.name}</option>
                            ))}
                          </SelectField>
                          <DialogActions>
                            <SubmitButton>Speichern</SubmitButton>
                          </DialogActions>
                        </ActionForm>
                      </Dialog>
                      {p.key.startsWith("x-") && p.result === "OPEN" && (
                        <ActionButton action={removeCheckAction} fields={{ orderId: order.id, itemId: p.id }} className="btn btn-quiet btn-sm btn-icon" confirm={`Prüfpunkt „${p.title}“ entfernen?`} ariaLabel={`Prüfpunkt ${p.title} entfernen`} title="Entfernen">
                          <Icon name="trash" size={12} />
                        </ActionButton>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {canEdit && (
        <ActionForm action={addCheckAction} resetOnSuccess className="mt-5 flex flex-wrap items-end gap-3">
          <input type="hidden" name="orderId" value={order.id} />
          <input type="hidden" name="orderItemId" value={item.id} />
          <Field label="Eigener Prüfpunkt" name="title" maxLength={160} required placeholder="z. B. Newsletter-Anmeldung getestet" className="min-w-0 flex-1 basis-64" />
          <SubmitButton className="btn btn-secondary">Punkt ergänzen</SubmitButton>
        </ActionForm>
      )}
    </div>
  );
}
