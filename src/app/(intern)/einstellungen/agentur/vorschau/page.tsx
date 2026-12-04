import { DocumentPreview } from "@/components/ui/document-preview";
import { ViewSwitch } from "@/components/ui/filter-bar";
import { Section } from "@/components/ui/page";
import { fileUrl } from "@/lib/files";
import { paramOf, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import { sampleDocument, sampleMail } from "@/server/settings";
import { ChangeList } from "../change-list";
import { getAgencyState } from "../data";

const PATH = "/einstellungen/agentur/vorschau";

export default async function AgencyPreviewPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  await requirePermission("settings.agency");
  const kind = paramOf(await searchParams, "beleg", ["rechnung", "angebot"] as const, "rechnung");
  const state = await getAgencyState();
  const doc = await sampleDocument(state.preview, kind === "angebot" ? "QUOTE" : "INVOICE");
  const mail = sampleMail(state.preview, 1);
  const hasDraft = state.changes.length > 0;
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="max-w-2xl text-sm text-ink-soft">
          {hasDraft
            ? "So sähen Belege und E-Mails mit dem Entwurf aus. Empfänger, Positionen und Beträge sind erfunden."
            : "So sehen Belege und E-Mails derzeit aus. Es gibt keinen Entwurf; Empfänger, Positionen und Beträge sind erfunden."}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <ViewSwitch
            label="Beispielbeleg"
            items={[
              { href: PATH, label: "Rechnung", icon: "receipt", active: kind === "rechnung" },
              { href: `${PATH}?beleg=angebot`, label: "Angebot", icon: "file", active: kind === "angebot" },
            ]}
          />
          <a href={`${PATH}/pdf?beleg=${kind}`} target="_blank" rel="noopener" className="btn btn-secondary btn-sm">
            Als PDF öffnen
          </a>
        </div>
      </div>

      <div className="grid items-start gap-x-10 gap-y-8 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0">
          <DocumentPreview doc={doc} logoUrl={doc.agency.logoFileId ? fileUrl(doc.agency.logoFileId) : null} />
          <p className="mt-2 text-sm text-ink-mute">Akzentfarbe, Papierton und Fußzeile zeigt das PDF so, wie es Kunden erhalten.</p>
        </div>
        <div className="min-w-0 space-y-8">
          {hasDraft && (
            <Section title="Änderungen im Entwurf" description="Veröffentlichen Sie den Entwurf oben, wenn alles stimmt.">
              <ChangeList changes={state.changes} />
            </Section>
          )}
          <Section title="E-Mail-Beispiel" description="Zahlungserinnerung der ersten Stufe mit Absender und Signatur.">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 border-y border-line py-2 text-sm">
              <dt className="text-ink-mute">Von</dt>
              <dd className="[overflow-wrap:anywhere]">{mail.from}</dd>
              <dt className="text-ink-mute">Antwort an</dt>
              <dd className="[overflow-wrap:anywhere]">{mail.replyTo ?? "die Absenderadresse"}</dd>
              <dt className="text-ink-mute">Betreff</dt>
              <dd className="[overflow-wrap:anywhere]">{mail.subject}</dd>
            </dl>
            <p className="mt-3 whitespace-pre-line text-sm text-ink-soft [overflow-wrap:anywhere]">{mail.body}</p>
          </Section>
        </div>
      </div>
    </div>
  );
}
