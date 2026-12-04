import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { PageHeader, State } from "@/components/ui/page";
import { companyScope, orderScope } from "@/lib/access";
import { formatDay, formatPeriod } from "@/lib/dates";
import { db } from "@/lib/db";
import { can, requirePermission } from "@/lib/session";
import { UPDATE_KINDS } from "@/server/client-updates";
import { discardUpdateAction, publishUpdateAction, saveUpdateAction } from "../../actions";
import { ReportsNav } from "../../nav";

export const metadata: Metadata = { title: "Kundenupdate" };

/** Ein Kundenupdate: als Entwurf bearbeiten, bewusst veröffentlichen oder verwerfen. */
export default async function UpdatePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePermission("reports.clients");
  const { id } = await params;
  const update = await db.clientUpdate.findFirst({
    where: { id, order: { AND: [orderScope(user), { company: companyScope(user) }] } },
    include: { order: { select: { id: true, number: true, title: true, company: { select: { id: true, name: true } } } } },
  });
  if (!update) notFound();
  const draft = update.status === "DRAFT";
  const kind = UPDATE_KINDS[update.kind as keyof typeof UPDATE_KINDS] ?? "Update";

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link href="/berichte/updates" className="link">
              Wochen- und Monatsupdates
            </Link>{" "}
            · {kind}
            {update.periodStart && update.periodEnd ? <> · <span className="num">{formatPeriod(update.periodStart, update.periodEnd)}</span></> : null}
          </>
        }
        title={update.title}
        description={
          <>
            <Link href={`/kunden/${update.order.company.id}`} className="link">
              {update.order.company.name}
            </Link>
            {" · "}
            <Link href={`/auftraege/${update.order.id}`} className="link">
              {update.order.number}
            </Link>
          </>
        }
        actions={<State tone={draft ? "open" : "ok"}>{draft ? "Entwurf" : `Veröffentlicht ${formatDay(update.publishedAt)}`}</State>}
      />
      <ReportsNav />
      {draft ? (
        <div className="max-w-3xl">
          <ActionForm key={update.updatedAt.getTime()} action={saveUpdateAction} className="space-y-4">
            <input type="hidden" name="updateId" value={update.id} />
            <Field label="Titel" name="title" required maxLength={200} defaultValue={update.title} />
            <TextArea label="Text an den Kunden" name="body" required rows={16} maxLength={10000} defaultValue={update.body} hint="Aus den Projektdaten vorbereitet. Kürzen und ergänzen Sie, was der Kunde wissen muss." />
            <div className="flex flex-wrap items-center gap-2">
              <SubmitButton pendingLabel="Wird gespeichert …">Entwurf speichern</SubmitButton>
              <ActionButton action={discardUpdateAction} fields={{ updateId: update.id }} className="btn btn-quiet" confirm="Diesen Entwurf endgültig verwerfen?">
                Entwurf verwerfen
              </ActionButton>
            </div>
          </ActionForm>
          <div className="mt-8 border-t border-line pt-5">
            <h2 className="text-md">Veröffentlichung</h2>
            {can(user, "portal.publish") ? (
              <>
                <p className="mt-1 mb-3 text-sm text-ink-mute">Veröffentlicht wird der zuletzt gespeicherte Stand. Er erscheint im Verlauf des Kundenportals und geht als Hinweis per E-Mail an die Kontakte mit Zugang.</p>
                <Dialog trigger="Update veröffentlichen" triggerClassName="btn btn-primary" title="Update veröffentlichen" description={`An die Kontakte von ${update.order.company.name} mit Portalzugang.`}>
                  <ActionForm action={publishUpdateAction} className="space-y-4">
                    <input type="hidden" name="updateId" value={update.id} />
                    <p className="text-base text-ink-soft">Ein veröffentlichtes Update lässt sich nicht mehr ändern oder zurückziehen.</p>
                    <CheckField name="confirm" required data-autofocus label="Ja, dieses Update für den Kunden veröffentlichen" />
                    <DialogActions>
                      <SubmitButton pendingLabel="Wird veröffentlicht …">Jetzt veröffentlichen</SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
              </>
            ) : (
              <p className="notice mt-2 text-sm">Veröffentlichen kann, wer das Recht „Im Kundenportal veröffentlichen“ hat. Bitte geben Sie den Entwurf an die Projektleitung.</p>
            )}
          </div>
        </div>
      ) : (
        <div className="max-w-2xl">
          <p className="notice notice-info mb-4 text-sm">So hat der Kunde das Update erhalten. Veröffentlichte Updates bleiben unverändert.</p>
          <p className="whitespace-pre-line text-md text-ink-soft [overflow-wrap:anywhere]">{update.body}</p>
        </div>
      )}
    </>
  );
}
