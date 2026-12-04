import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Brand } from "@/components/ui/brand";
import { Icon } from "@/components/ui/icons";
import { clock, formatDay, toDay } from "@/lib/dates";
import { formatFileSize } from "@/lib/format";
import { getAgency } from "@/lib/settings";
import { ALLOWED_TYPES } from "@/lib/storage";
import { lookupDownloadGrant } from "@/server/files";

// Der Link trägt das Kennzeichen der Freigabe: nicht indexieren, nicht als Herkunft weitergeben.
export const metadata: Metadata = { title: "Datei herunterladen", referrer: "no-referrer", robots: { index: false, follow: false } };

function Explained({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <h1 className="statement mt-10 text-3xl [overflow-wrap:anywhere]">{title}</h1>
      <div className="mt-3 space-y-3 text-md text-ink-soft">{children}</div>
    </>
  );
}

/**
 * Öffentliche Seite zu einem Downloadlink. Sie zeigt, welche Datei bereitsteht und wie lange –
 * der Abruf selbst geschieht erst auf Knopfdruck und wird dabei geprüft und gezählt.
 */
export default async function DownloadPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const [agency, grant] = await Promise.all([getAgency(), lookupDownloadGrant(token)]);
  const contact = agency.email ? (
    <p>
      Bitte wenden Sie sich an {agency.name}:{" "}
      <a href={`mailto:${agency.email}`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
        {agency.email}
      </a>
      {agency.phone ? ` oder ${agency.phone}` : ""}.
    </p>
  ) : (
    <p>Bitte wenden Sie sich an {agency.name}.</p>
  );

  return (
    <main id="inhalt" className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center px-5 py-10 md:px-8">
      <Brand identity={{ name: agency.name, logoUrl: agency.logoFileId ? "/api/agentur/logo" : null }} size="lg" />
      {!grant ? (
        <Explained title="Diesen Downloadlink gibt es nicht.">
          <p>Die Adresse ist unvollständig oder die Datei wurde entfernt.</p>
          {contact}
        </Explained>
      ) : grant.state === "REVOKED" ? (
        <Explained title="Dieser Downloadlink wurde zurückgezogen.">
          <p>Die Datei lässt sich über diese Adresse nicht mehr abrufen.</p>
          {contact}
        </Explained>
      ) : grant.state === "EXPIRED" ? (
        <Explained title="Dieser Downloadlink ist abgelaufen.">
          <p>
            Er galt bis zum <span className="num">{formatDay(toDay(grant.expiresAt))}</span>. Wenn Sie die Datei noch brauchen, erhalten Sie einen neuen Link.
          </p>
          {contact}
        </Explained>
      ) : grant.state === "USED_UP" ? (
        <Explained title="Dieser Downloadlink ist aufgebraucht.">
          <p>Die vereinbarte Zahl von Abrufen ist erreicht. Wenn Sie die Datei noch einmal brauchen, erhalten Sie einen neuen Link.</p>
          {contact}
        </Explained>
      ) : (
        <>
          <h1 className="statement mt-10 text-3xl">{agency.name} stellt Ihnen eine Datei bereit.</h1>
          <div className="mt-6 flex items-start gap-3 border-y border-line-strong py-4">
            <Icon name="file" size={20} className="mt-0.5 flex-none text-ink-mute" />
            <div className="min-w-0">
              <p className="text-md font-medium text-ink [overflow-wrap:anywhere]">{grant.file.originalName}</p>
              <p className="mt-0.5 text-sm text-ink-mute">
                {ALLOWED_TYPES[grant.file.mimeType]?.label ?? "Datei"} · <span className="num">{formatFileSize(grant.file.sizeBytes)}</span>
              </p>
            </div>
          </div>
          <form method="post" action={`/api/dateien/freigabe/${encodeURIComponent(token)}`} className="mt-6">
            <button type="submit" className="btn btn-primary btn-lg">
              <Icon name="download" size={16} /> Datei herunterladen
            </button>
          </form>
          <p className="mt-4 text-sm text-ink-mute">
            Gültig bis{" "}
            <span className="num">
              {formatDay(toDay(grant.expiresAt))}, {clock(grant.expiresAt)} Uhr
            </span>{" "}
            · noch <span className="num">{grant.remaining}</span> {grant.remaining === 1 ? "Abruf" : "Abrufe"} möglich. Jeder Abruf wird gezählt.
          </p>
        </>
      )}
    </main>
  );
}
