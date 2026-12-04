"use client";

import { useEffect } from "react";
import { Signet } from "@/components/ui/brand";

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <main id="inhalt" className="mx-auto flex min-h-[70dvh] max-w-xl flex-col justify-center px-6 py-16">
      <Signet size={28} />
      <p className="label mt-8">Unerwarteter Fehler</p>
      <h1 className="statement mt-2 text-4xl">Das hat nicht funktioniert.</h1>
      <p className="mt-3 text-md text-ink-mute">
        Die Seite konnte nicht geladen werden. Ihre gespeicherten Daten sind davon nicht betroffen. Versuchen Sie es erneut – bleibt der Fehler, hilft die Kennung unten bei der Suche im Protokoll.
      </p>
      {error.digest && <p className="num mt-2 text-xs text-ink-mute">Kennung: {error.digest}</p>}
      <div className="mt-6 flex gap-2">
        <button type="button" className="btn btn-primary" onClick={reset}>
          Erneut versuchen
        </button>
        {/* Nach einem Fehler bewusst vollständig neu laden statt innerhalb der Anwendung zu wechseln. */}
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
        <a href="/" className="btn btn-secondary">
          Zur Übersicht
        </a>
      </div>
    </main>
  );
}
