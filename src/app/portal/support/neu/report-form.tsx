"use client";

import Link from "next/link";
import { useId, useRef, useState } from "react";
import { ActionForm, CheckField, Field, SelectField, Spinner, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { reportTicketAction } from "../actions";

type Upload = { status: "idle" } | { status: "uploading"; name: string; progress: number } | { status: "done"; name: string; id: string } | { status: "failed"; name: string; error: string };

/** Bildschirmfoto: wird sofort übertragen und hängt danach als verstecktes Feld am Formular. */
function ScreenshotUpload({ onBusy }: { onBusy: (busy: boolean) => void }) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [upload, setUpload] = useState<Upload>({ status: "idle" });

  const send = (file: File) => {
    setUpload({ status: "uploading", name: file.name, progress: 0 });
    onBusy(true);
    const body = new FormData();
    body.set("file", file);
    body.set("category", "SCREENSHOT");
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/dateien");
    xhr.responseType = "json";
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) setUpload({ status: "uploading", name: file.name, progress: Math.round((event.loaded / event.total) * 100) });
    };
    const fail = (error: string) => {
      setUpload({ status: "failed", name: file.name, error });
      onBusy(false);
    };
    xhr.onload = () => {
      const response = xhr.response as { ok: boolean; error?: string; file?: { id: string; name: string } } | null;
      if (xhr.status === 200 && response?.ok && response.file) {
        setUpload({ status: "done", name: response.file.name, id: response.file.id });
        onBusy(false);
      } else fail(response?.error ?? "Die Datei konnte nicht hochgeladen werden.");
    };
    xhr.onerror = () => fail("Verbindung unterbrochen – die Datei wurde nicht übertragen.");
    xhr.send(body);
    if (inputRef.current) inputRef.current.value = "";
  };

  return (
    <div className="min-w-0">
      <p className="mb-1 text-sm font-medium text-ink-soft">Bildschirmfoto</p>
      {upload.status === "done" && <input type="hidden" name="screenshotFileId" value={upload.id} />}
      <input ref={inputRef} id={id} type="file" accept="image/*,application/pdf" className="sr-only" onChange={(e) => e.target.files?.[0] && send(e.target.files[0])} />
      {upload.status === "done" ? (
        <div className="flex min-h-14 items-center gap-3 rounded-md border border-line bg-white px-4 py-3">
          <Icon name="check" size={16} className="flex-none text-green" />
          <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{upload.name}</span>
          <button type="button" className="btn btn-quiet btn-sm flex-none" onClick={() => setUpload({ status: "idle" })}>
            Entfernen
          </button>
        </div>
      ) : (
        <label htmlFor={id} className="flex min-h-14 cursor-pointer items-center gap-3 rounded-md border border-dashed border-line-input bg-white px-4 py-3 text-md text-ink-soft hover:border-cobalt hover:text-cobalt-deep [input:focus-visible+&]:outline-2 [input:focus-visible+&]:outline-offset-2 [input:focus-visible+&]:outline-cobalt">
          {upload.status === "uploading" ? <Spinner size={18} /> : <Icon name="upload" size={18} className="flex-none" />}
          <span className="min-w-0">
            <span className="block font-medium [overflow-wrap:anywhere]">{upload.status === "uploading" ? `${upload.name} wird übertragen … ${upload.progress} %` : "Bildschirmfoto hinzufügen"}</span>
            <span className="block text-sm text-ink-mute">Foto aufnehmen oder Datei auswählen (Bild oder PDF)</span>
          </span>
        </label>
      )}
      {upload.status === "failed" && (
        <p role="alert" className="mt-1 text-sm font-medium text-red">
          {upload.name}: {upload.error}
        </p>
      )}
    </div>
  );
}

export function ReportForm({ sites, orders }: { sites: { id: string; name: string }[]; orders: { id: string; label: string }[] }) {
  const [busy, setBusy] = useState(false);
  return (
    <ActionForm action={reportTicketAction} className="mt-6 grid gap-5" draftKey="portal-anliegen">
      <Field label="Worum geht es?" name="title" required maxLength={160} size="lg" placeholder="z. B. Kontaktformular sendet nicht" />
      <TextArea label="Beschreibung" name="description" required rows={6} maxLength={5000} size="lg" hint="Was haben Sie getan, was ist passiert, was hätten Sie erwartet?" />
      <Field label="Adresse der betroffenen Seite" name="url" maxLength={500} size="lg" inputMode="url" autoCapitalize="none" placeholder="www.ihre-website.example/kontakt" hint="Kopieren Sie die Adresse aus der Adresszeile Ihres Browsers." />
      {sites.length === 1 && <input type="hidden" name="managedSiteId" value={sites[0].id} />}
      {sites.length > 1 && (
        <SelectField label="Website" name="managedSiteId" defaultValue="" size="lg">
          <option value="">Bitte wählen</option>
          {sites.map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </SelectField>
      )}
      {sites.length === 0 && orders.length === 1 && <input type="hidden" name="orderId" value={orders[0].id} />}
      {sites.length === 0 && orders.length > 1 && (
        <SelectField label="Zu welchem Auftrag?" name="orderId" defaultValue="" size="lg">
          <option value="">Weiß ich nicht</option>
          {orders.map((o) => (
            <option key={o.id} value={o.id}>{o.label}</option>
          ))}
        </SelectField>
      )}
      <ScreenshotUpload onBusy={setBusy} />
      <CheckField name="urgent" label="Es ist dringend" hint="Zum Beispiel: Die Website ist nicht erreichbar oder Anfragen kommen nicht an." />
      <div className="flex flex-col gap-2 sm:flex-row">
        <SubmitButton className="btn btn-primary btn-lg" disabled={busy} pendingLabel="Wird gesendet …">
          Anliegen senden
        </SubmitButton>
        <Link href="/portal/support" className="btn btn-quiet btn-lg">
          Abbrechen
        </Link>
      </div>
    </ActionForm>
  );
}
