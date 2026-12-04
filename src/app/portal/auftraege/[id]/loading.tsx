/**
 * Platzhalter, während ein Reiter des Auftrags lädt. Er steht bewusst unterhalb des Auftragsrahmens:
 * Kopf und Reiter bleiben stehen, und ob der Auftrag überhaupt freigeschaltet ist, entscheidet
 * sich vor der ersten Ausgabe – fremde Adressen antworten mit „nicht gefunden“ (404).
 */
export default function PortalOrderLoading() {
  return (
    <div className="max-w-2xl space-y-3" aria-busy="true" aria-label="Wird geladen">
      <div className="skeleton h-3 w-28" />
      <div className="skeleton h-8 w-4/5" />
      <div className="skeleton h-4 w-full" />
      <div className="skeleton h-4 w-2/3" />
      <div className="skeleton mt-6 h-12 w-full" />
      <div className="skeleton h-12 w-full" />
      <div className="skeleton h-12 w-full" />
    </div>
  );
}
