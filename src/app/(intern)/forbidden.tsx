import Link from "next/link";

// Innerhalb des Agenturrahmens: kein eigenes <main>, der Rahmen stellt es bereits.
export default function Forbidden() {
  return (
    <div className="mx-auto max-w-xl py-16 sm:py-24">
      <p className="label">Keine Berechtigung</p>
      <h1 className="statement mt-2 text-3xl sm:text-4xl">Dieser Bereich ist für Ihre Rolle nicht freigeschaltet.</h1>
      <p className="mt-3 text-md text-ink-mute">Wenn Sie den Zugriff für Ihre Arbeit brauchen, kann die Inhaberin oder der Inhaber ihn unter Einstellungen → Benutzer und Rollen als Zusatzrecht vergeben.</p>
      <div className="mt-6">
        <Link href="/heute" className="btn btn-primary">
          Zu „Heute“
        </Link>
      </div>
    </div>
  );
}
