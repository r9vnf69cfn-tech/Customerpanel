"use client";

import { useState } from "react";
import { Dialog, DialogActions, useDialog } from "@/components/ui/dialog";
import { ActionForm, Field, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import { createGrantAction } from "./actions";

interface Created {
  url: string;
  expires: string;
  maxDownloads: number;
}

function Done() {
  const dialog = useDialog();
  return (
    <div className="mt-5 flex justify-end border-t border-line pt-4">
      <button type="button" className="btn btn-primary" onClick={() => dialog?.close()}>
        Fertig
      </button>
    </div>
  );
}

/**
 * „Downloadlink erstellen“: Link mit Ablauf und begrenzter Zahl von Abrufen für Menschen ohne
 * Portalzugang. Die Adresse steht nur unmittelbar nach dem Erstellen hier – gespeichert ist
 * allein ihr Hash, sie lässt sich später nicht wieder anzeigen.
 */
export function GrantDialog({ orderId, fileId, fileName, maxDays, maxDownloads }: { orderId: string; fileId: string; fileName: string; maxDays: number; maxDownloads: number }) {
  const [created, setCreated] = useState<Created | null>(null);
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.url);
      setCopied(true);
      toast.ok("Adresse kopiert.");
    } catch {
      toast.error("Die Adresse konnte nicht kopiert werden. Bitte markieren und kopieren Sie sie von Hand.");
    }
  };

  return (
    <Dialog
      trigger={<><Icon name="link" size={13} /> Downloadlink erstellen</>}
      triggerClassName="btn btn-secondary btn-sm"
      title="Downloadlink erstellen"
      description={`Für „${fileName}“ – zum Weitergeben an jemanden ohne Portalzugang.`}
      onOpenChange={(open) => {
        if (!open) {
          setCreated(null);
          setCopied(false);
        }
      }}
    >
      {created ? (
        <div>
          <label htmlFor="grant-url" className="mb-1 block text-sm font-medium text-ink-soft">
            Adresse zum Weitergeben
          </label>
          <div className="flex gap-2">
            <input id="grant-url" readOnly value={created.url} className="input num min-w-0 flex-1" onFocus={(event) => event.currentTarget.select()} data-autofocus />
            <button type="button" className="btn btn-secondary flex-none" onClick={copy}>
              <Icon name={copied ? "check" : "copy"} size={13} /> {copied ? "Kopiert" : "Kopieren"}
            </button>
          </div>
          <p className="mt-2 text-sm text-ink-soft">
            Gültig bis <span className="num">{created.expires}</span>, höchstens <span className="num">{created.maxDownloads}</span> {created.maxDownloads === 1 ? "Abruf" : "Abrufe"}.
          </p>
          <p className="notice notice-info mt-3">
            <Icon name="info" className="mt-0.5 flex-none" />
            <span>Die Adresse wird nur jetzt angezeigt. Wer sie kennt, kann die Datei ohne Anmeldung herunterladen – bis sie abläuft oder Sie den Link widerrufen.</span>
          </p>
          <Done />
        </div>
      ) : (
        <ActionForm
          action={createGrantAction}
          closeOnSuccess={false}
          onSuccess={(result) => {
            const data = result.data as { path: string; expires: string; maxDownloads: number } | undefined;
            if (data) setCreated({ url: `${window.location.origin}${data.path}`, expires: data.expires, maxDownloads: data.maxDownloads });
          }}
          className="grid gap-4 sm:grid-cols-2"
        >
          <input type="hidden" name="orderId" value={orderId} />
          <input type="hidden" name="fileId" value={fileId} />
          <Field label="Gültig für (Tage)" name="days" type="number" inputMode="numeric" min={1} max={maxDays} defaultValue={7} required hint={`Höchstens ${maxDays} Tage.`} data-autofocus />
          <Field label="Höchstzahl der Abrufe" name="maxDownloads" type="number" inputMode="numeric" min={1} max={maxDownloads} defaultValue={5} required hint="Jeder Abruf wird gezählt." />
          <p className="text-sm text-ink-mute sm:col-span-2">Der Link gilt für genau diese Fassung der Datei. Er lässt sich jederzeit widerrufen; jeder Schritt steht im Protokoll.</p>
          <div className="sm:col-span-2">
            <DialogActions>
              <SubmitButton pendingLabel="Wird erstellt …">Downloadlink erstellen</SubmitButton>
            </DialogActions>
          </div>
        </ActionForm>
      )}
    </Dialog>
  );
}
