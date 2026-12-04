import Link from "next/link";

/** Unbekannte und nicht freigeschaltete Adressen sehen für den Kunden gleich aus. */
export default function PortalNotFound() {
  return (
    <div className="max-w-xl py-8">
      <p className="label">Nicht gefunden</p>
      <h1 className="statement mt-2 text-3xl sm:text-4xl">Diese Seite ist nicht vorhanden oder für Sie nicht freigeschaltet.</h1>
      <p className="mt-3 text-md text-ink-soft">Vielleicht ist der Link veraltet, oder der Vorgang gehört zu einem Auftrag, an dem Sie nicht beteiligt sind. In der Übersicht finden Sie alles, was für Sie offen ist.</p>
      <div className="mt-6">
        <Link href="/portal" className="btn btn-primary btn-lg w-full sm:w-auto">
          Zur Übersicht
        </Link>
      </div>
    </div>
  );
}
