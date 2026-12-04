"use client";

import { useState } from "react";
import { DialogActions } from "@/components/ui/dialog";
import { FileInput } from "@/components/ui/file-input";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { BRAND_ASSET_KIND } from "@/lib/labels";
import { saveBrandAssetAction } from "../actions";

type Kind = "LOGO" | "COLOR" | "FONT" | "TONALITY" | "CLAIM" | "PHOTO" | "VIDEO" | "REFERENCE";

const KINDS: Kind[] = ["LOGO", "COLOR", "FONT", "TONALITY", "CLAIM", "PHOTO", "VIDEO", "REFERENCE"];

const TITLE_EXAMPLE: Record<Kind, string> = {
  LOGO: "z. B. Logo quer, farbig",
  COLOR: "z. B. Hausfarbe",
  FONT: "z. B. Überschriften",
  TONALITY: "z. B. Ansprache der Kunden",
  CLAIM: "z. B. Leitsatz",
  PHOTO: "z. B. Teamfoto",
  VIDEO: "z. B. Imagefilm",
  REFERENCE: "z. B. Website, die dem Kunden gefällt",
};

const FILE_ACCEPT: Partial<Record<Kind, string>> = {
  LOGO: "image/*,.svg,.pdf,.eps,.ai",
  PHOTO: "image/*",
  VIDEO: "video/*",
  FONT: ".otf,.ttf,.woff,.woff2,.zip,.pdf",
  REFERENCE: "image/*,.pdf",
};

export interface AssetFormValue {
  id: string;
  kind: Kind;
  title: string;
  brandId: string | null;
  value: string | null;
  usageScope: string | null;
  expiresAt: string;
  notes: string | null;
  fileName: string | null;
}

/** Ein Eintrag der Markenbibliothek. Welche Felder gebraucht werden, hängt von der Art ab. */
export function BrandAssetForm({ companyId, brands, asset }: { companyId: string; brands: { id: string; name: string }[]; asset?: AssetFormValue }) {
  const [kind, setKind] = useState<Kind>(asset?.kind ?? "LOGO");
  const [color, setColor] = useState(asset?.kind === "COLOR" ? (asset.value ?? "") : "");
  const needsFile = kind === "LOGO" || kind === "PHOTO" || kind === "VIDEO";
  const optionalFile = kind === "FONT" || kind === "REFERENCE";
  const validColor = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.test(color.trim());

  return (
    <ActionForm action={saveBrandAssetAction} className="grid gap-4 sm:grid-cols-2">
      <input type="hidden" name="companyId" value={companyId} />
      {asset && <input type="hidden" name="assetId" value={asset.id} />}
      {asset ? (
        <input type="hidden" name="kind" value={asset.kind} />
      ) : (
        <SelectField label="Art" name="kind" value={kind} onChange={(event) => setKind(event.target.value as Kind)} data-autofocus>
          {KINDS.map((entry) => (
            <option key={entry} value={entry}>
              {BRAND_ASSET_KIND[entry]}
            </option>
          ))}
        </SelectField>
      )}
      <Field label="Bezeichnung" name="title" defaultValue={asset?.title ?? ""} required maxLength={160} placeholder={TITLE_EXAMPLE[kind]} className={asset ? "sm:col-span-2" : ""} data-autofocus={asset ? true : undefined} />

      {kind === "COLOR" && (
        <div className="flex items-end gap-3 sm:col-span-2">
          <span
            className="mb-px h-[2.125rem] w-[2.125rem] flex-none rounded-sm border border-line-strong"
            style={validColor ? { backgroundColor: color.trim().startsWith("#") ? color.trim() : `#${color.trim()}` } : undefined}
            aria-hidden="true"
          />
          <Field label="Farbwert" name="value" value={color} onChange={(event) => setColor(event.target.value)} required maxLength={7} placeholder="#1F6B3A" hint="Sechsstellig, wie im Gestaltungshandbuch des Kunden." className="flex-1" autoComplete="off" />
        </div>
      )}
      {kind === "FONT" && <Field label="Schrift und Schnitte" name="value" defaultValue={asset?.value ?? ""} required maxLength={300} placeholder="z. B. Instrument Sans, 400 und 600" className="sm:col-span-2" />}
      {(kind === "TONALITY" || kind === "CLAIM") && (
        <TextArea
          label={kind === "TONALITY" ? "So spricht die Marke" : "Wortlaut"}
          name="value"
          defaultValue={asset?.value ?? ""}
          required
          rows={4}
          maxLength={2000}
          className="sm:col-span-2"
          hint={kind === "CLAIM" ? "Genau so, wie die Aussage verwendet werden darf." : "Anrede, Wortwahl, was zu vermeiden ist."}
        />
      )}
      {kind === "REFERENCE" && <Field label="Adresse" name="value" defaultValue={asset?.value ?? ""} maxLength={500} placeholder="https://" inputMode="url" className="sm:col-span-2" hint="Oder unten eine Datei hochladen." />}

      {(needsFile || optionalFile) && (
        <div className="sm:col-span-2">
          <FileInput
            key={kind}
            name="fileId"
            label={asset?.fileName ? "Datei ersetzen" : needsFile ? "Datei" : "Datei (optional)"}
            hint={asset?.fileName ? `Bisher: ${asset.fileName}` : kind === "LOGO" ? "Am besten als Vektordatei (SVG, PDF) oder PNG mit transparentem Hintergrund." : undefined}
            accept={FILE_ACCEPT[kind]}
            required={needsFile && !asset?.fileName}
            companyId={companyId}
            category="BRAND"
          />
        </div>
      )}

      <SelectField label="Marke" name="brandId" defaultValue={asset?.brandId ?? ""}>
        <option value="">Gilt für alle Marken</option>
        {brands.map((brand) => (
          <option key={brand.id} value={brand.id}>
            {brand.name}
          </option>
        ))}
      </SelectField>
      <Field label="Nutzbar bis" name="expiresAt" type="date" defaultValue={asset?.expiresAt ?? ""} hint="Nur bei befristeten Rechten, z. B. Fotolizenz." />
      <Field label="Nutzungsumfang" name="usageScope" defaultValue={asset?.usageScope ?? ""} maxLength={300} placeholder="z. B. Website und Anzeigen, nicht für Druck" className="sm:col-span-2" />
      <TextArea label="Hinweis" name="notes" defaultValue={asset?.notes ?? ""} rows={2} maxLength={2000} className="sm:col-span-2" />
      <div className="sm:col-span-2">
        <DialogActions>
          <SubmitButton pendingLabel="Speichert …">{asset ? "Eintrag speichern" : "In die Bibliothek aufnehmen"}</SubmitButton>
        </DialogActions>
      </div>
    </ActionForm>
  );
}
