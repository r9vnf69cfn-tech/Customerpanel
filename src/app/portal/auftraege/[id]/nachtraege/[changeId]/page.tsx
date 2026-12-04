import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, CheckField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { formatDay, formatInstant } from "@/lib/dates";
import { formatDuration, formatMoney, formatPercent, formatQuantity } from "@/lib/money";
import { portalChange } from "@/server/changes";
import { getOrder } from "../../../../data";
import { confirmChangeAction, declineChangeAction } from "./actions";

export const metadata: Metadata = { title: "Nachtrag" };

const STATE: Record<string, { label: string; tone: "warn" | "ok" | "neutral" }> = {
  OFFERED: { label: "wartet auf Entscheidung", tone: "warn" },
  CONFIRMED: { label: "bestätigt", tone: "ok" },
  DECLINED: { label: "abgelehnt", tone: "neutral" },
  WITHDRAWN: { label: "zurückgezogen", tone: "neutral" },
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-6 gap-y-1 border-b border-line py-4 sm:grid-cols-[11rem_minmax(0,1fr)]">
      <dt className="label pt-0.5">{label}</dt>
      <dd className="min-w-0 text-base text-ink [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/**
 * Ein Nachtrag aus Sicht des Kunden: was bisher vereinbart ist, was hinzukäme, was es kostet
 * und was es für den Termin bedeutet. Bestätigen kann nur, wer in diesem Auftrag über das
 * Budget entscheidet; alle anderen lesen mit, sehen aber keinen Preis.
 */
export default async function PortalChangePage({ params }: { params: Promise<{ id: string; changeId: string }> }) {
  const { id, changeId } = await params;
  const order = await getOrder(id);
  const change = await portalChange(order.viewer, order.id, changeId);
  if (!change) notFound();

  const state = STATE[change.status] ?? STATE.OFFERED;
  const offered = change.status === "OFFERED";
  const lead = order.leadUser;

  return (
    <article className="max-w-2xl">
      <Link href={`/portal/auftraege/${order.id}`} className="-ml-1 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} />
        Zum Auftrag
      </Link>
      <p className="label mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>
          Nachtrag <span className="num">{change.number}</span>
        </span>
        <State tone={state.tone}>{offered && change.mayDecide ? "wartet auf Ihre Entscheidung" : state.label}</State>
      </p>
      <h2 className="statement mt-2 text-2xl [overflow-wrap:anywhere] sm:text-3xl">{change.title}</h2>
      {offered && <p className="mt-2 text-base text-ink-soft">Diese Ergänzung gehört nicht zum vereinbarten Umfang. Sie wird erst umgesetzt und berechnet, wenn sie bestätigt ist.</p>}

      {change.status === "CONFIRMED" && (
        <div className="notice notice-ok mt-5">
          <p className="font-medium">
            Bestätigt am {formatInstant(change.confirmedAt)}
            {change.confirmedByName ? ` von ${change.confirmedByName}` : ""}
            {change.confirmationMethod ? ` (${change.confirmationMethod})` : ""}.
          </p>
          <p className="mt-1">
            {change.applied ? "Die Ergänzung gehört jetzt zum vereinbarten Umfang." : "Die Ergänzung wird in den vereinbarten Umfang übernommen."}
            {change.seesPrice && change.netCents !== null ? ` Berechnet werden ${formatMoney(change.netCents)} netto – einmal, mit einer der nächsten Rechnungen.` : ""}
          </p>
        </div>
      )}
      {change.status === "DECLINED" && (
        <div className="notice notice-info mt-5">
          <p className="font-medium">Abgelehnt am {formatDay(change.declinedAt)}. Der vereinbarte Umfang bleibt unverändert.</p>
          {change.declineReason && <p className="mt-1">Begründung: {change.declineReason}</p>}
        </div>
      )}
      {change.status === "WITHDRAWN" && <p className="notice notice-info mt-5">Dieser Nachtrag wurde zurückgezogen. Der vereinbarte Umfang bleibt unverändert, berechnet wird nichts.</p>}

      <dl className="mt-6 border-t border-line">
        {change.customerWish && (
          <Row label="Ihr Wunsch">
            <p className="whitespace-pre-line">{change.customerWish}</p>
          </Row>
        )}
        <Row label="Bisher vereinbart">
          <p className="whitespace-pre-line text-ink-soft">{change.agreedScope || "–"}</p>
        </Row>
        <Row label="Was hinzukommt">
          <p className="whitespace-pre-line">{change.addition || "–"}</p>
          {change.deliverableTitles.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-ink-soft">
              {change.deliverableTitles.map((t) => (
                <li key={t} className="flex gap-2">
                  <span className="mt-[0.6em] h-1 w-1 shrink-0 rounded-full bg-ink-faint" aria-hidden="true" />
                  <span>{t}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-sm text-ink-mute">
            Umfang: <span className="num">{formatQuantity(change.quantityMilli)}</span> {change.unit}
          </p>
        </Row>
        {change.extraMinutes ? (
          <Row label="Mehraufwand">
            <span className="num">{formatDuration(change.extraMinutes)}</span> zusätzliche Arbeit
          </Row>
        ) : null}
        <Row label="Preis">
          {change.seesPrice && change.netCents !== null ? (
            <table className="w-full max-w-sm text-base">
              <tbody>
                <tr>
                  <td className="py-0.5 text-ink-soft">Netto</td>
                  <td className="num py-0.5 text-right">{formatMoney(change.netCents)}</td>
                </tr>
                <tr>
                  <td className="py-0.5 text-ink-soft">Umsatzsteuer {formatPercent(change.taxRateBp)}</td>
                  <td className="num py-0.5 text-right">{formatMoney(change.taxCents)}</td>
                </tr>
                <tr className="border-t border-line-strong font-medium">
                  <td className="pt-1.5">Gesamt</td>
                  <td className="num pt-1.5 text-right">{formatMoney(change.grossCents)}</td>
                </tr>
              </tbody>
            </table>
          ) : (
            <p className="text-ink-soft">Den Preis sieht, wer in diesem Auftrag über das Budget entscheidet{change.deciders.length > 0 ? `: ${change.deciders.join(", ")}` : ""}.</p>
          )}
        </Row>
        <Row label="Auswirkung auf den Termin">
          {change.scheduleImpactDays > 0 ? (
            <>
              <p>
                Der Zeitplan verschiebt sich um <span className="num">{change.scheduleImpactDays}</span> {change.scheduleImpactDays === 1 ? "Werktag" : "Werktage"}.
              </p>
              {change.shifts.length > 0 && (
                <ul className="mt-2 space-y-1 text-ink-soft">
                  {change.shifts.map((s) => (
                    <li key={s.title} className="flex flex-wrap justify-between gap-x-4">
                      <span className="min-w-0 [overflow-wrap:anywhere]">{s.title}</span>
                      <span className="num">
                        <span className="text-ink-mute line-through decoration-line-strong">{formatDay(s.from)}</span> → {formatDay(s.to)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <p>Der Zeitplan bleibt unverändert.</p>
          )}
        </Row>
      </dl>

      {offered && (
        <section className="mt-7" aria-labelledby="entscheidung">
          <h3 id="entscheidung" className="text-lg">
            {change.mayDecide ? "Ihre Entscheidung" : "Entscheidung"}
          </h3>
          {change.mayDecide && change.netCents !== null ? (
            <>
              <ActionForm action={confirmChangeAction} className="mt-3 space-y-4">
                <input type="hidden" name="orderId" value={order.id} />
                <input type="hidden" name="changeId" value={change.id} />
                <input type="hidden" name="shownNetCents" value={change.netCents} />
                <input type="hidden" name="version" value={change.lockVersion} />
                <CheckField
                  name="agree"
                  required
                  label={
                    <>
                      Ich bestätige den Nachtrag über <span className="num">{formatMoney(change.grossCents)}</span> (<span className="num">{formatMoney(change.netCents)}</span> netto).
                    </>
                  }
                  hint="Damit gehört die Ergänzung zum vereinbarten Umfang und wird einmal berechnet."
                />
                <SubmitButton className="btn btn-primary btn-lg w-full sm:w-auto" pendingLabel="Bestätigt …">
                  Nachtrag bestätigen
                </SubmitButton>
              </ActionForm>
              <div className="mt-3">
                <Dialog trigger="Ablehnen" triggerClassName="btn btn-quiet w-full sm:w-auto" title="Nachtrag ablehnen" description="Der vereinbarte Umfang bleibt dann unverändert. Es entstehen keine Kosten.">
                  <ActionForm action={declineChangeAction} className="space-y-4">
                    <input type="hidden" name="orderId" value={order.id} />
                    <input type="hidden" name="changeId" value={change.id} />
                    <TextArea label="Warum lehnen Sie ab?" name="reason" required rows={3} maxLength={1000} hint="Ein Satz genügt – zum Beispiel „zu teuer“ oder „machen wir später“." data-autofocus />
                    <DialogActions>
                      <SubmitButton className="btn btn-secondary" pendingLabel="Sendet …">
                        Nachtrag ablehnen
                      </SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
              </div>
            </>
          ) : order.viewer.preview ? (
            <p className="notice notice-info mt-3">In der Vorschau lässt sich nichts bestätigen oder ablehnen.</p>
          ) : (
            <p className="notice notice-info mt-3">
              {change.deciders.length > 0
                ? `Über diesen Nachtrag entscheidet ${change.deciders.join(" oder ")}. Sie können ihn lesen, aber nicht bestätigen.`
                : `In diesem Auftrag ist noch niemand benannt, der über das Budget entscheidet.${lead ? ` Bitte wenden Sie sich an ${lead.name}.` : ""}`}
            </p>
          )}
        </section>
      )}
    </article>
  );
}
