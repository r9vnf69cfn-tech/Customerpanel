import Link from "next/link";
import { Signet } from "@/components/ui/brand";

export default function NotFound() {
  return (
    <main id="inhalt" className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center px-6 py-16">
      <Signet size={28} />
      <p className="label mt-8">Fehler 404</p>
      <h1 className="statement mt-2 text-4xl">Diese Seite gibt es nicht.</h1>
      <p className="mt-3 text-md text-ink-mute">
        Die Adresse ist falsch geschrieben oder der Vorgang wurde entfernt. Wenn Sie über einen Link hierher gekommen sind, ist er vermutlich veraltet.
      </p>
      <div className="mt-6">
        <Link href="/" className="btn btn-primary">
          Zur Übersicht
        </Link>
      </div>
    </main>
  );
}
