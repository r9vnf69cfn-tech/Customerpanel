// Ergebnis einer Serveraktion. Von Server und Client gemeinsam genutzt.
export type ActionResult<T = unknown> =
  | { ok: true; message?: string; data?: T }
  | { ok: false; error: string; fieldErrors?: Record<string, string>; conflict?: boolean };

export type FormActionFn = (prev: ActionResult | null, formData: FormData) => Promise<ActionResult>;
