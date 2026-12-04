import type { ImportMapping, ImportPreview } from "@/server/ads-data";

// Ergebnis der Dateiprüfung, wie es der Importdialog vom Server erhält (nur Typen).

export interface ImportInspection {
  headers: string[];
  mapping: ImportMapping;
  /** Vorschau; fehlt, solange die Zuordnung nicht vollständig ist. */
  preview: (ImportPreview & { moreRows: number; moreErrors: number }) | null;
  mappingError: string | null;
}

export interface ImportOutcome {
  batchId: string;
  repeated: boolean;
  imported: number;
  updated: number;
  unchanged: number;
  failed: number;
}
