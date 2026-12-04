import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { PageHeader, Section, State } from "@/components/ui/page";
import { formatInstant } from "@/lib/dates";
import { requirePermission } from "@/lib/session";
import { emailPreview, loadEmailTemplate } from "@/server/templates";
import { discardEmailAction, publishEmailAction, saveEmailDraftAction, sendTestEmailAction } from "../../actions";

export const metadata: Metadata = { title: "E-Mail-Vorlage" };

export default async function EmailTemplatePage({ params }: { params: Promise<{ key: string }> }) {
  const user = await requirePermission("templates.manage");
  const { key } = await params;
  const state = await loadEmailTemplate(decodeURIComponent(key));
  if (!state) notFound();
  const current = state.draft ?? state.published;
  const [preview, live] = await Promise.all([emailPreview(state, "draft"), state.draft ? emailPreview(state, "published") : null]);
  return (
    <div>
      <PageHeader
        eyebrow={
          <Link href="/vorlagen/e-mails" className="link">
            Vorlagen · E-Mails
          </Link>
        }
        title={state.name}
        description={state.description}
      />
      {state.draft && (
        <div className="notice notice-info mb-6 flex-col sm:flex-row sm:items-center sm:justify-between" role="status">
          <div className="min-w-0">
            <p className="font-medium text-ink">Entwurf – noch nicht veröffentlicht</p>
            <p>
              Zuletzt gespeichert {state.updatedBy ? `von ${state.updatedBy} ` : ""}am {formatInstant(state.updatedAt)}. Versendet wird weiter der veröffentlichte Text.
            </p>
          </div>
          <div className="flex flex-none flex-wrap items-center gap-2">
            <Dialog trigger="Veröffentlichen …" triggerClassName="btn btn-primary btn-sm" title={`„${state.name}“ veröffentlichen`} description="Neue Nachrichten verwenden ab dann den neuen Text. Bereits versendete Nachrichten bleiben, wie sie sind." wide>
              <div className="grid gap-5 text-sm md:grid-cols-2">
                <div className="min-w-0">
                  <p className="label mb-1">Bisher</p>
                  <p className="font-medium [overflow-wrap:anywhere]">{state.published.subject}</p>
                  <p className="mt-2 whitespace-pre-line text-ink-soft [overflow-wrap:anywhere]">{state.published.body}</p>
                </div>
                <div className="min-w-0">
                  <p className="label mb-1">Neu</p>
                  <p className="font-medium [overflow-wrap:anywhere]">{state.draft.subject}</p>
                  <p className="mt-2 whitespace-pre-line [overflow-wrap:anywhere]">{state.draft.body}</p>
                </div>
              </div>
              <ActionForm action={publishEmailAction}>
                <input type="hidden" name="key" value={state.key} />
                <input type="hidden" name="stamp" value={state.stamp} />
                <DialogActions>
                  <SubmitButton pendingLabel="Wird veröffentlicht …" data-autofocus>
                    Neuen Text veröffentlichen
                  </SubmitButton>
                </DialogActions>
              </ActionForm>
            </Dialog>
            <ActionButton action={discardEmailAction} fields={{ key: state.key }} confirm="Entwurf verwerfen? Der veröffentlichte Text bleibt bestehen." className="btn btn-quiet btn-sm">
              Entwurf verwerfen
            </ActionButton>
          </div>
        </div>
      )}

      <div className="grid gap-x-10 gap-y-8 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <ActionForm key={state.stamp} action={saveEmailDraftAction}>
            <input type="hidden" name="key" value={state.key} />
            <input type="hidden" name="stamp" value={state.stamp} />
            <div className="grid gap-4">
              <Field label="Betreff" name="subject" required defaultValue={current.subject} maxLength={200} />
              <TextArea label="Text" name="body" required rows={14} defaultValue={current.body} hint="Die Signatur der Agentur wird beim Versand angehängt." />
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <SubmitButton pendingLabel="Wird gespeichert …">Entwurf speichern</SubmitButton>
              <p className="min-w-0 flex-1 basis-48 text-sm text-ink-mute">Speichern veröffentlicht nichts.</p>
            </div>
          </ActionForm>

          <Section title="Platzhalter" description="Werden beim Versand durch die Angaben des Vorgangs ersetzt. Andere Platzhalter lehnt das Speichern ab." className="mt-8">
            <dl className="border-b border-line text-sm">
              {state.placeholders.map((p) => (
                <div key={p.name} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-x-4 border-t border-line py-1.5">
                  <dt className="font-mono text-xs text-ink [overflow-wrap:anywhere]">{`{${p.name}}`}</dt>
                  <dd className="min-w-0 text-ink-soft">
                    {p.description}
                    {p.sample && <span className="block whitespace-pre-line text-xs text-ink-mute [overflow-wrap:anywhere]">Beispiel: {p.sample}</span>}
                  </dd>
                </div>
              ))}
            </dl>
          </Section>
        </div>

        <div className="min-w-0">
          <Section
            title={state.draft ? "Vorschau des Entwurfs" : "Vorschau"}
            description="Mit Beispielwerten, so wie die Nachricht im Ausgang stünde. Zeigt den zuletzt gespeicherten Stand."
            actions={
              <ActionButton action={sendTestEmailAction} fields={{ key: state.key }} className="btn btn-secondary btn-sm" title={`Geht an ${user.email}`}>
                Test-E-Mail an mich senden
              </ActionButton>
            }
          >
            <div className="panel p-4 sm:p-5">
              <p className="label mb-1">Betreff</p>
              <p className="font-medium [overflow-wrap:anywhere]">{preview.subject}</p>
              <div className="rule my-3" />
              <p className="whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{preview.body}</p>
            </div>
            <p className="mt-2 text-sm text-ink-mute">
              Die Test-E-Mail geht an {user.email}. Im Testbetrieb bleibt sie im{" "}
              <Link href="/einstellungen/testpostfach" className="link">
                Testpostfach
              </Link>
              .
            </p>
          </Section>
          {live && (
            <Section title="Veröffentlicht" className="mt-8">
              <div className="text-sm">
                <State tone="ok">wird derzeit versendet</State>
                <p className="mt-2 font-medium [overflow-wrap:anywhere]">{live.subject}</p>
                <p className="mt-2 whitespace-pre-line text-ink-mute [overflow-wrap:anywhere]">{live.body}</p>
              </div>
            </Section>
          )}
        </div>
      </div>
    </div>
  );
}
