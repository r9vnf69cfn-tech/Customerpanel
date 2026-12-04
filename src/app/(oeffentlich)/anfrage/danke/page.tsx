import type { Metadata } from "next";
import Link from "next/link";
import { Brand } from "@/components/ui/brand";
import { Icon } from "@/components/ui/icons";
import { getAgency } from "@/lib/settings";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Anfrage erhalten", robots: { index: false } };

export default async function InquiryThanksPage() {
  const agency = await getAgency();
  return (
    <div className="mx-auto w-full max-w-3xl px-5 pb-16 pt-8 sm:px-8 sm:pt-12">
      <header>
        <Brand identity={{ name: agency.name, logoUrl: agency.logoFileId ? "/api/agentur/logo" : null }} size="lg" />
      </header>
      <main id="inhalt" className="mt-10 sm:mt-14">
        <p className="label flex items-center gap-2 text-green">
          <Icon name="check" size={14} /> Anfrage erhalten
        </p>
        <h1 className="statement mt-2 text-3xl sm:text-4xl">Vielen Dank. Wir melden uns innerhalb von zwei Werktagen.</h1>
        <p className="mt-4 max-w-2xl text-md text-ink-soft">Wir sehen uns Ihre Angaben an und rufen Sie an oder schreiben Ihnen, um ein erstes Gespräch zu vereinbaren. Danach erhalten Sie ein Angebot, das Sie in Ruhe online prüfen können.</p>
        {(agency.phone || agency.email) && (
          <p className="mt-6 text-base text-ink-mute">
            Wenn es eilt:{" "}
            {agency.phone && (
              <a href={`tel:${agency.phone.replace(/[^\d+]/g, "")}`} className="num link">
                {agency.phone}
              </a>
            )}
            {agency.phone && agency.email && " oder "}
            {agency.email && (
              <a href={`mailto:${agency.email}`} className="link [overflow-wrap:anywhere]">
                {agency.email}
              </a>
            )}
          </p>
        )}
        <p className="mt-8">
          <Link href="/anfrage" className="btn btn-quiet -ml-2">
            <Icon name="arrow-left" size={13} /> Weitere Anfrage stellen
          </Link>
        </p>
      </main>
    </div>
  );
}
