import type { Metadata } from "next";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FileThumb } from "@/components/ui/file-chip";
import { ActionButton, ActionForm, CheckField, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Section, State } from "@/components/ui/page";
import { daysBetween, formatDay, isoDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatFileSize } from "@/lib/format";
import { BRAND_ASSET_KIND } from "@/lib/labels";
import { BRAND_ASSET_KINDS } from "@/server/customers";
import { deleteBrandAction, deleteBrandAssetAction, deleteLocationAction, saveBrandAction, saveLocationAction } from "../actions";
import { loadCompanyFile } from "../data";
import { BrandAssetForm } from "./asset-form";

export const metadata: Metadata = { title: "Marken" };

const GROUP_TITLE: Record<string, string> = {
  LOGO: "Logos",
  COLOR: "Farben",
  FONT: "Schriften",
  TONALITY: "Tonalität",
  CLAIM: "Werbeaussagen",
  PHOTO: "Fotos",
  VIDEO: "Videos",
  REFERENCE: "Referenzen",
};

export default async function CompanyBrandsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { company, perms, today } = await loadCompanyFile(id);
  const editable = perms.manage && !company.archivedAt;
  const [brands, locations, assets] = await Promise.all([
    db.brand.findMany({ where: { companyId: id }, orderBy: [{ isDefault: "desc" }, { name: "asc" }], include: { _count: { select: { orders: true, quotes: true, assets: true } } } }),
    db.location.findMany({ where: { companyId: id }, orderBy: [{ isMain: "desc" }, { name: "asc" }], include: { _count: { select: { orders: true } } } }),
    db.brandAsset.findMany({
      where: { companyId: id },
      orderBy: [{ createdAt: "asc" }],
      include: { brand: { select: { id: true, name: true } }, file: { select: { id: true, originalName: true, mimeType: true, sizeBytes: true, deletedAt: true } } },
    }),
  ]);
  const brandOptions = brands.map((b) => ({ id: b.id, name: b.name }));
  const groups = BRAND_ASSET_KINDS.map((kind) => ({ kind, items: assets.filter((a) => a.kind === kind) })).filter((group) => group.items.length > 0);

  const addAsset = editable && (
    <Dialog trigger={<><Icon name="plus" size={13} /> Eintrag hinzufügen</>} triggerClassName="btn btn-primary btn-sm" title="In die Markenbibliothek aufnehmen" wide>
      <BrandAssetForm companyId={company.id} brands={brandOptions} />
    </Dialog>
  );

  return (
    <div className="space-y-10">
      <div className="grid gap-x-10 gap-y-10 lg:grid-cols-2">
        <Section
          title="Marken"
          description="Unter welchen Namen der Kunde auftritt."
          actions={
            editable && (
              <Dialog trigger={<><Icon name="plus" size={12} /> Marke anlegen</>} triggerClassName="btn btn-secondary btn-sm" title="Marke anlegen">
                <ActionForm action={saveBrandAction} className="space-y-4">
                  <input type="hidden" name="companyId" value={company.id} />
                  <Field label="Name der Marke" name="name" required maxLength={120} data-autofocus />
                  <Field label="Kurzbeschreibung" name="description" maxLength={600} placeholder="Wofür steht die Marke?" />
                  <TextArea label="Tonalität" name="tonality" rows={3} maxLength={2000} hint="Wie spricht die Marke? Du oder Sie, sachlich oder locker." />
                  {brands.length > 0 && <CheckField name="isDefault" label="Als Standardmarke verwenden" hint="Wird bei neuen Angeboten vorgeschlagen." />}
                  <DialogActions>
                    <SubmitButton pendingLabel="Legt an …">Marke anlegen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )
          }
        >
          {brands.length === 0 ? (
            <p className="text-sm text-ink-mute">Noch keine Marke angelegt. Ohne eigene Marke tritt der Kunde unter seinem Firmennamen auf.</p>
          ) : (
            <ul className="border-t border-line-strong">
              {brands.map((brand) => {
                const used = brand._count.orders + brand._count.quotes;
                return (
                  <li key={brand.id} className="border-b border-line py-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                      <p className="min-w-0 text-md font-semibold text-ink [overflow-wrap:anywhere]">
                        {brand.name}
                        {brand.isDefault && brands.length > 1 && <span className="label ml-2.5 text-cobalt-deep">Standard</span>}
                      </p>
                      {editable && (
                        <div className="-mr-2 flex items-center gap-1">
                          <Dialog trigger="Bearbeiten" triggerClassName="btn btn-quiet btn-sm" triggerLabel={`Marke ${brand.name} bearbeiten`} title={`Marke ${brand.name}`}>
                            <ActionForm action={saveBrandAction} className="space-y-4">
                              <input type="hidden" name="companyId" value={company.id} />
                              <input type="hidden" name="brandId" value={brand.id} />
                              <Field label="Name der Marke" name="name" defaultValue={brand.name} required maxLength={120} data-autofocus />
                              <Field label="Kurzbeschreibung" name="description" defaultValue={brand.description ?? ""} maxLength={600} />
                              <TextArea label="Tonalität" name="tonality" defaultValue={brand.tonality ?? ""} rows={3} maxLength={2000} />
                              {!brand.isDefault && <CheckField name="isDefault" label="Als Standardmarke verwenden" hint="Wird bei neuen Angeboten vorgeschlagen." />}
                              <DialogActions>
                                <SubmitButton pendingLabel="Speichert …">Marke speichern</SubmitButton>
                              </DialogActions>
                            </ActionForm>
                          </Dialog>
                          {used === 0 && brand._count.assets === 0 && (
                            <ActionButton action={deleteBrandAction} fields={{ companyId: company.id, brandId: brand.id }} className="btn btn-quiet btn-icon btn-sm" ariaLabel={`Marke ${brand.name} entfernen`} title="Marke entfernen" confirm={`Marke „${brand.name}“ entfernen?`}>
                              <Icon name="trash" size={13} />
                            </ActionButton>
                          )}
                        </div>
                      )}
                    </div>
                    {brand.description && <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">{brand.description}</p>}
                    {brand.tonality && <p className="prose-plain mt-1.5 border-l-2 border-line-strong pl-2.5 text-sm text-ink-soft">{brand.tonality}</p>}
                    <p className="mt-1 text-xs text-ink-mute">{used > 0 ? `Verwendet in ${brand._count.orders} ${brand._count.orders === 1 ? "Auftrag" : "Aufträgen"} und ${brand._count.quotes} ${brand._count.quotes === 1 ? "Angebot" : "Angeboten"}` : "Noch in keinem Angebot oder Auftrag verwendet"}</p>
                  </li>
                );
              })}
            </ul>
          )}
        </Section>

        <Section
          title="Standorte"
          description="Wo der Kunde sitzt und arbeitet – für regionale Kampagnen und Einträge."
          actions={
            editable && (
              <Dialog trigger={<><Icon name="plus" size={12} /> Standort anlegen</>} triggerClassName="btn btn-secondary btn-sm" title="Standort anlegen">
                <ActionForm action={saveLocationAction} className="grid gap-4 sm:grid-cols-3">
                  <input type="hidden" name="companyId" value={company.id} />
                  <Field label="Bezeichnung" name="name" required maxLength={120} placeholder="z. B. Filiale Bonn" className="sm:col-span-3" data-autofocus />
                  <Field label="Straße und Hausnummer" name="street" required maxLength={160} className="sm:col-span-3" />
                  <Field label="Postleitzahl" name="zip" required maxLength={12} inputMode="numeric" />
                  <Field label="Ort" name="city" required maxLength={120} className="sm:col-span-2" />
                  <Field label="Telefon" name="phone" maxLength={40} inputMode="tel" className="sm:col-span-3" />
                  {locations.length > 0 && <CheckField name="isMain" label="Das ist der Hauptsitz" className="sm:col-span-3" />}
                  <div className="sm:col-span-3">
                    <DialogActions>
                      <SubmitButton pendingLabel="Legt an …">Standort anlegen</SubmitButton>
                    </DialogActions>
                  </div>
                </ActionForm>
              </Dialog>
            )
          }
        >
          {locations.length === 0 ? (
            <p className="text-sm text-ink-mute">Noch kein Standort hinterlegt.</p>
          ) : (
            <ul className="border-t border-line-strong">
              {locations.map((location) => (
                <li key={location.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 border-b border-line py-3">
                  <div className="min-w-0">
                    <p className="text-md font-semibold text-ink [overflow-wrap:anywhere]">
                      {location.name}
                      {location.isMain && locations.length > 1 && <span className="label ml-2.5 text-cobalt-deep">Hauptsitz</span>}
                    </p>
                    <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">
                      {[location.street, `${location.zip} ${location.city}`.trim(), location.country !== "Deutschland" ? location.country : null].filter(Boolean).join(", ") || "Ohne Anschrift"}
                    </p>
                    {location.phone && <p className="num text-sm text-ink-mute">{location.phone}</p>}
                  </div>
                  {editable && (
                    <div className="-mr-2 flex items-center gap-1">
                      <Dialog trigger="Bearbeiten" triggerClassName="btn btn-quiet btn-sm" triggerLabel={`Standort ${location.name} bearbeiten`} title={`Standort ${location.name}`}>
                        <ActionForm action={saveLocationAction} className="grid gap-4 sm:grid-cols-3">
                          <input type="hidden" name="companyId" value={company.id} />
                          <input type="hidden" name="locationId" value={location.id} />
                          <Field label="Bezeichnung" name="name" defaultValue={location.name} required maxLength={120} className="sm:col-span-3" data-autofocus />
                          <Field label="Straße und Hausnummer" name="street" defaultValue={location.street} required maxLength={160} className="sm:col-span-3" />
                          <Field label="Postleitzahl" name="zip" defaultValue={location.zip} required maxLength={12} inputMode="numeric" />
                          <Field label="Ort" name="city" defaultValue={location.city} required maxLength={120} className="sm:col-span-2" />
                          <Field label="Land" name="country" defaultValue={location.country} maxLength={80} />
                          <Field label="Telefon" name="phone" defaultValue={location.phone ?? ""} maxLength={40} inputMode="tel" className="sm:col-span-2" />
                          {!location.isMain && <CheckField name="isMain" label="Das ist der Hauptsitz" className="sm:col-span-3" />}
                          <div className="sm:col-span-3">
                            <DialogActions>
                              <SubmitButton pendingLabel="Speichert …">Standort speichern</SubmitButton>
                            </DialogActions>
                          </div>
                        </ActionForm>
                      </Dialog>
                      {location._count.orders === 0 && (
                        <ActionButton action={deleteLocationAction} fields={{ companyId: company.id, locationId: location.id }} className="btn btn-quiet btn-icon btn-sm" ariaLabel={`Standort ${location.name} entfernen`} title="Standort entfernen" confirm={`Standort „${location.name}“ entfernen?`}>
                          <Icon name="trash" size={13} />
                        </ActionButton>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>

      <Section title="Markenbibliothek" description="Was für jede Gestaltung gebraucht wird – einmal abgelegt, für alle Aufträge dieses Kunden." actions={groups.length > 0 ? addAsset : undefined}>
        {groups.length === 0 ? (
          <EmptyState icon="layers" title="Die Markenbibliothek ist noch leer" action={addAsset || undefined}>
            Logos, Farben, Schriften, Tonalität, Werbeaussagen, Fotos, Videos und Referenzen. Geprüftes Material aus Aufträgen bleibt am Auftrag – hier steht, was dauerhaft gilt.
          </EmptyState>
        ) : (
          <div className="space-y-7">
            {groups.map((group) => (
              <div key={group.kind}>
                <h3 className="label border-b border-line-strong pb-1.5">
                  {GROUP_TITLE[group.kind]} <span className="num font-normal text-ink-faint">{group.items.length}</span>
                </h3>
                <ul className={group.kind === "TONALITY" || group.kind === "CLAIM" ? "" : "grid gap-x-8 sm:grid-cols-2 xl:grid-cols-3"}>
                  {group.items.map((asset) => {
                    const file = asset.file && !asset.file.deletedAt ? asset.file : null;
                    const daysLeft = asset.expiresAt ? daysBetween(today, asset.expiresAt) : null;
                    const isLink = asset.kind === "REFERENCE" && !!asset.value && /^https?:\/\//i.test(asset.value);
                    return (
                      <li key={asset.id} className="flex min-w-0 items-start gap-3 border-b border-line py-3">
                        {asset.kind === "COLOR" && asset.value && <span className="mt-0.5 h-10 w-10 flex-none rounded-sm border border-line-strong" style={{ backgroundColor: asset.value }} aria-hidden="true" />}
                        {file && asset.kind !== "COLOR" && <FileThumb file={file} size={44} className="mt-0.5 flex-none" />}
                        <div className="min-w-0 flex-1">
                          <p className="text-base font-medium text-ink [overflow-wrap:anywhere]">{asset.title}</p>
                          {asset.kind === "COLOR" && <p className="num text-sm text-ink-soft">{asset.value}</p>}
                          {asset.kind === "FONT" && <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">{asset.value}</p>}
                          {(asset.kind === "TONALITY" || asset.kind === "CLAIM") && <p className="prose-plain mt-0.5 max-w-3xl text-base text-ink-soft">{asset.value}</p>}
                          {asset.kind === "REFERENCE" &&
                            asset.value &&
                            (isLink ? (
                              <a href={asset.value} target="_blank" rel="noopener noreferrer" className="link inline-flex max-w-full items-center gap-1 text-sm [overflow-wrap:anywhere]">
                                {asset.value.replace(/^https?:\/\//i, "")} <Icon name="external" size={11} className="flex-none" />
                              </a>
                            ) : (
                              <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">{asset.value}</p>
                            ))}
                          {file && (
                            <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                              <a href={`/api/dateien/${file.id}?download=1`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                                {file.originalName}
                              </a>{" "}
                              <span className="num">· {formatFileSize(file.sizeBytes)}</span>
                            </p>
                          )}
                          {(asset.brand || asset.usageScope) && (
                            <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">{[asset.brand ? `Marke ${asset.brand.name}` : null, asset.usageScope ? `Nutzung: ${asset.usageScope}` : null].filter(Boolean).join(" · ")}</p>
                          )}
                          {asset.expiresAt && daysLeft !== null && (
                            <p className="mt-0.5 text-sm">
                              {daysLeft < 0 ? (
                                <State tone="bad">Nutzung abgelaufen am {formatDay(asset.expiresAt)}</State>
                              ) : daysLeft <= 30 ? (
                                <State tone="warn">Nutzbar nur noch bis {formatDay(asset.expiresAt)}</State>
                              ) : (
                                <span className="num text-ink-mute">nutzbar bis {formatDay(asset.expiresAt)}</span>
                              )}
                            </p>
                          )}
                          {asset.notes && <p className="prose-plain mt-0.5 text-sm text-ink-mute">{asset.notes}</p>}
                        </div>
                        {editable && (
                          <div className="-mr-2 flex flex-none items-center">
                            <Dialog trigger={<Icon name="edit" size={13} />} triggerClassName="btn btn-quiet btn-icon btn-sm" triggerLabel={`${asset.title} bearbeiten`} title={`${BRAND_ASSET_KIND[asset.kind]}: ${asset.title}`} wide>
                              <BrandAssetForm
                                companyId={company.id}
                                brands={brandOptions}
                                asset={{ id: asset.id, kind: asset.kind, title: asset.title, brandId: asset.brandId, value: asset.value, usageScope: asset.usageScope, expiresAt: isoDay(asset.expiresAt), notes: asset.notes, fileName: file?.originalName ?? null }}
                              />
                            </Dialog>
                            <ActionButton action={deleteBrandAssetAction} fields={{ companyId: company.id, assetId: asset.id }} className="btn btn-quiet btn-icon btn-sm" ariaLabel={`${asset.title} entfernen`} title="Eintrag entfernen" confirm={`„${asset.title}“ aus der Markenbibliothek entfernen?`}>
                              <Icon name="trash" size={13} />
                            </ActionButton>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}
