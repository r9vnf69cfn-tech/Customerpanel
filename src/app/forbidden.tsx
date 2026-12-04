import Link from "next/link";
import { Signet } from "@/components/ui/brand";

export default function Forbidden() {
  return (
    <main id="inhalt" className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center px-6 py-16">
      <Signet size={28} />
      <p className="label mt-8">Keine Berechtigung</p>
      <h1 className="statement mt-2 text-4xl">Dieser Bereich ist für Ihre Rolle nicht freigeschaltet.</h1>
      <p className="mt-3 text-md text-ink-mute">
        Wenn Sie den Zugriff für Ihre Arbeit brauchen, kann die Inhaberin oder der Inhaber ihn unter Einstellungen → Benutzer und Rollen als Zusatzrecht vergeben.
      </p>
      <div className="mt-6">
        <Link href="/" className="btn btn-primary">
          Zur Übersicht
        </Link>
      </div>
    </main>
  );
}
