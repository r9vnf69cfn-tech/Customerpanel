"use client";

import { useCallback, useId, useRef, useState } from "react";
import { UPLOAD_HINT, Uploader } from "@/components/portal/uploader";
import { Spinner } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import type { ActionResult } from "@/lib/action-types";
import { deliverMaterialAction } from "../../../actions";

/**
 * Lieferung zu einer Materialanforderung: Datei wählen genügt. Sobald alle gewählten Dateien
 * übertragen sind, gehen sie gemeinsam als eine Lieferung ein – ohne weiteren Schritt, den man
 * auf dem Smartphone vergessen könnte. Scheitert die Übertragung oder die Übermittlung, bleibt
 * die Datei stehen und lässt sich erneut senden.
 */
export function DeliverForm({ orderId, materialRequestId, label }: { orderId: string; materialRequestId: string; label: string }) {
  const noteId = useId();
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [consumed, setConsumed] = useState<ReadonlySet<string>>(new Set());
  const ready = useRef<string[]>([]);
  const busy = useRef(false);
  const blocked = useRef(false);

  const deliver = useCallback(
    async (ids: string[]) => {
      if (busy.current || ids.length === 0) return;
      busy.current = true;
      setSending(true);
      setError(null);
      const formData = new FormData();
      formData.set("materialRequestId", materialRequestId);
      for (const id of ids) formData.append("files[]", id);
      if (note.trim()) formData.set("note", note.trim());
      let result: ActionResult | null;
      try {
        result = await deliverMaterialAction(null, formData);
      } catch {
        result = null;
      }
      busy.current = false;
      setSending(false);
      if (result?.ok) {
        blocked.current = false;
        setConsumed((previous) => new Set([...previous, ...ids]));
        setNote("");
        if (result.message) toast.ok(result.message);
      } else {
        // Nicht von selbst wiederholen – der Kunde stößt den neuen Versuch an.
        blocked.current = true;
        setError(result ? result.error : typeof navigator !== "undefined" && !navigator.onLine ? "Keine Verbindung. Die Datei ist hochgeladen, aber noch nicht bei uns eingegangen." : "Die Datei ist hochgeladen, konnte aber nicht übermittelt werden.");
      }
    },
    [materialRequestId, note],
  );

  return (
    <div className="space-y-2.5">
      <details className="group">
        <summary className="inline-flex min-h-8 list-none items-center gap-1.5 text-sm text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
          <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
          <span className="underline decoration-line-strong underline-offset-4">Hinweis dazu schreiben</span>
        </summary>
        <div className="mt-1.5">
          <label htmlFor={noteId} className="mb-1 block text-sm font-medium text-ink-soft">
            Hinweis für uns <span className="font-normal text-ink-mute">(freiwillig, vor dem Hochladen ausfüllen)</span>
          </label>
          <textarea id={noteId} className="input input-lg" rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
      </details>
      <Uploader
        orderId={orderId}
        category="MATERIAL"
        label={label}
        hint={UPLOAD_HINT}
        consumed={consumed}
        onChange={(state) => {
          ready.current = state.done.map((file) => file.id);
          if (!state.busy && ready.current.length > 0 && !blocked.current) void deliver(ready.current);
        }}
      />
      <div aria-live="polite" className="text-sm">
        {sending ? (
          <p className="inline-flex items-center gap-1.5 text-ink-mute">
            <Spinner size={12} /> Wird übermittelt …
          </p>
        ) : error ? (
          <div className="notice notice-bad">
            <Icon name="alert" className="mt-0.5 flex-none" />
            <div className="min-w-0">
              <p className="font-medium">{error}</p>
              <button
                type="button"
                className="btn btn-secondary mt-2"
                onClick={() => {
                  blocked.current = false;
                  void deliver(ready.current);
                }}
              >
                <Icon name="refresh" size={13} /> Erneut übermitteln
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
