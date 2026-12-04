import Link from "next/link";

// Innerhalb des Agenturrahmens: kein eigenes <main>, der Rahmen stellt es bereits.
export default function NotFound() {
  return (
    <div className="mx-auto max-w-xl py-16 sm:py-24">
      <p className="label">Fehler 404</p>
      <h1 className="statement mt-2 text-3xl sm:text-4xl">Diese Seite gibt es nicht.</h1>
      <p className="mt-3 text-md text-ink-mute">Die Adresse ist falsch geschrieben, der Vorgang wurde entfernt oder er ist für Sie nicht freigeschaltet. Wenn Sie über einen Link hierher gekommen sind, ist er vermutlich veraltet.</p>
      <div className="mt-6 flex flex-wrap gap-2">
        <Link href="/heute" className="btn btn-primary">
          Zu „Heute“
        </Link>
        <Link href="/suche" className="btn btn-secondary">
          Suchen
        </Link>
      </div>
    </div>
  );
}
