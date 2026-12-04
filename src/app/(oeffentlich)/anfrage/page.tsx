import type { Metadata } from "next";
import { Brand } from "@/components/ui/brand";
import { getAgency } from "@/lib/settings";
import { BUDGET_RANGES, INQUIRY_ORIGINS, INQUIRY_SERVICES, inquiryFormToken, START_OPTIONS } from "@/server/leads";
import { submitInquiryAction } from "./actions";
import { InquiryForm } from "./inquiry-form";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const agency = await getAgency();
  return { title: `Anfrage · ${agency.name}`, robots: { index: true } };
}

/** Anfrageformular für die Website der Agentur. Ohne Anmeldung erreichbar. */
export default async function InquiryPage() {
  const agency = await getAgency();
  // Signierter Zeitpunkt der Auslieferung: Einsendungen innerhalb weniger Sekunden stammen von Programmen.
  const formToken = inquiryFormToken();
  return (
    <div className="mx-auto w-full max-w-3xl px-5 pb-16 pt-8 sm:px-8 sm:pt-12">
      <header>
        <Brand identity={{ name: agency.name, logoUrl: agency.logoFileId ? "/api/agentur/logo" : null }} size="lg" />
      </header>
      <main id="inhalt" className="mt-10 sm:mt-14">
        <h1 className="statement text-3xl sm:text-4xl">Anfrage</h1>
        <p className="mt-3 max-w-2xl text-md text-ink-soft">Sagen Sie uns, was Sie vorhaben. Mit Ihren Angaben können wir das erste Gespräch gut vorbereiten – es dauert etwa drei Minuten.</p>
        <div className="mt-9">
          <InquiryForm action={submitInquiryAction} services={INQUIRY_SERVICES} budgets={BUDGET_RANGES} starts={START_OPTIONS} origins={INQUIRY_ORIGINS} formToken={formToken} agencyName={agency.name} />
        </div>
      </main>
      <footer className="mt-14 flex flex-wrap gap-x-5 gap-y-1 border-t border-line pt-5 text-sm text-ink-mute">
        <span className="font-medium text-ink-soft">{agency.name}</span>
        {agency.phone && (
          <a href={`tel:${agency.phone.replace(/[^\d+]/g, "")}`} className="num hover:text-ink">
            {agency.phone}
          </a>
        )}
        {agency.email && (
          <a href={`mailto:${agency.email}`} className="[overflow-wrap:anywhere] hover:text-ink">
            {agency.email}
          </a>
        )}
      </footer>
    </div>
  );
}
