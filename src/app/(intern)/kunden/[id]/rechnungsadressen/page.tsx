import type { Metadata } from "next";
import Link from "next/link";
import { forbidden } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Section } from "@/components/ui/page";
import { db } from "@/lib/db";
import { deleteBillingAddressAction, saveBillingAddressAction, setDefaultBillingAddressAction } from "../actions";
import { loadCompanyFile } from "../data";

export const metadata: Metadata = { title: "Rechnungsadressen" };

interface AddressValue {
  id: string;
  label: string;
  recipient: string;
  addressLine: string | null;
  street: string;
  zip: string;
  city: string;
  country: string;
  countryCode: string;
  email: string | null;
  vatId: string | null;
  leitwegId: string | null;
  isDefault: boolean;
}

function AddressFields({ address, suggestion, first }: { address?: AddressValue; suggestion?: string; first: boolean }) {
  return (
    <>
      <Field label="Bezeichnung" name="label" defaultValue={address?.label ?? (first ? "Rechnungsadresse" : "")} maxLength={80} placeholder="z. B. Buchhaltung Zentrale" className="sm:col-span-6" data-autofocus hint="Nur zur Unterscheidung in der Agentur." />
      <Field label="Rechnungsempfänger" name="recipient" defaultValue={address?.recipient ?? suggestion ?? ""} required maxLength={200} className="sm:col-span-6" hint="Firmierung, wie sie auf der Rechnung stehen muss." />
      <Field label="Zusatz" name="addressLine" defaultValue={address?.addressLine ?? ""} maxLength={200} placeholder="z. B. Abteilung Buchhaltung" className="sm:col-span-6" />
      <Field label="Straße und Hausnummer" name="street" defaultValue={address?.street ?? ""} required maxLength={160} className="sm:col-span-6" />
      <Field label="Postleitzahl" name="zip" defaultValue={address?.zip ?? ""} required maxLength={12} inputMode="numeric" className="sm:col-span-2" />
      <Field label="Ort" name="city" defaultValue={address?.city ?? ""} required maxLength={120} className="sm:col-span-4" />
      <Field label="Land" name="country" defaultValue={address?.country ?? "Deutschland"} maxLength={80} className="sm:col-span-4" />
      <Field label="Länderkürzel" name="countryCode" defaultValue={address?.countryCode ?? "DE"} maxLength={2} className="sm:col-span-2" hint="Für die E-Rechnung." />
      <Field label="E-Mail für Rechnungen" name="email" type="email" defaultValue={address?.email ?? ""} maxLength={200} className="sm:col-span-6" />
      <Field label="USt-IdNr." name="vatId" defaultValue={address?.vatId ?? ""} maxLength={40} placeholder="DE123456789" className="sm:col-span-3" />
      <Field label="Leitweg-ID" name="leitwegId" defaultValue={address?.leitwegId ?? ""} maxLength={60} className="sm:col-span-3" hint="Nur für öffentliche Auftraggeber." />
      {!address?.isDefault && !first && <CheckField name="isDefault" label="Als Standard verwenden" hint="Gilt für neue Aufträge und Belege ohne eigene Zuordnung." className="sm:col-span-6" />}
    </>
  );
}

export default async function CompanyBillingAddressesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { company, perms, orders } = await loadCompanyFile(id);
  if (!perms.full) forbidden();
  const editable = perms.manage && !company.archivedAt;
  const addresses = await db.billingAddress.findMany({ where: { companyId: id }, orderBy: [{ isDefault: "desc" }, { label: "asc" }] });
  const ordersOf = (addressId: string) => orders.filter((o) => o.billingAddressId === addressId && o.status !== "CANCELLED");

  const add = editable && (
    <Dialog trigger={<><Icon name="plus" size={13} /> Rechnungsadresse anlegen</>} triggerClassName="btn btn-primary btn-sm" title="Rechnungsadresse anlegen" wide>
      <ActionForm action={saveBillingAddressAction} className="grid gap-4 sm:grid-cols-6">
        <input type="hidden" name="companyId" value={company.id} />
        <AddressFields suggestion={company.legalName ?? company.name} first={addresses.length === 0} />
        <div className="sm:col-span-6">
          <DialogActions>
            <SubmitButton pendingLabel="Legt an …">Rechnungsadresse anlegen</SubmitButton>
          </DialogActions>
        </div>
      </ActionForm>
    </Dialog>
  );

  return (
    <Section
      title="Rechnungsadressen"
      description="An wen Rechnungen gehen. Ausgestellte Rechnungen behalten die Anschrift, mit der sie ausgestellt wurden – Änderungen gelten für künftige Belege."
      actions={addresses.length > 0 ? add : undefined}
    >
      {addresses.length === 0 ? (
        <EmptyState icon="receipt" title="Noch keine Rechnungsadresse" action={add || undefined}>
          Ohne Rechnungsadresse lässt sich keine Rechnung ausstellen. Hinterlegen Sie Empfänger und Anschrift – bei Geschäftskunden im Ausland oder öffentlichen Auftraggebern auch USt-IdNr. und Leitweg-ID.
        </EmptyState>
      ) : (
        <ul className={`grid gap-px overflow-hidden rounded-md border border-line bg-line ${addresses.length > 1 ? "lg:grid-cols-2" : "max-w-2xl"}`}>
          {addresses.map((address) => {
            const used = ordersOf(address.id);
            return (
              <li key={address.id} className="flex min-w-0 flex-col bg-paper px-4 py-4">
                <p className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                  <span className="label">{address.label}</span>
                  {address.isDefault && addresses.length > 1 && <span className="label text-cobalt-deep">Standard</span>}
                </p>
                <address className="mt-1.5 text-base not-italic text-ink [overflow-wrap:anywhere]">
                  <span className="block font-semibold">{address.recipient}</span>
                  {address.addressLine && <span className="block">{address.addressLine}</span>}
                  <span className="block">{address.street}</span>
                  <span className="block">
                    <span className="num">{address.zip}</span> {address.city}
                  </span>
                  {address.country !== "Deutschland" && <span className="block">{address.country}</span>}
                </address>
                <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
                  <dt className="text-ink-mute">E-Mail</dt>
                  <dd className="text-ink-soft [overflow-wrap:anywhere]">{address.email ?? "–"}</dd>
                  <dt className="text-ink-mute">USt-IdNr.</dt>
                  <dd className="num text-ink-soft [overflow-wrap:anywhere]">{address.vatId ?? (company.vatId ? `${company.vatId} (aus den Stammdaten)` : "–")}</dd>
                  <dt className="text-ink-mute">Leitweg-ID</dt>
                  <dd className="num text-ink-soft [overflow-wrap:anywhere]">{address.leitwegId ?? (company.leitwegId ? `${company.leitwegId} (aus den Stammdaten)` : "–")}</dd>
                  <dt className="text-ink-mute">Aufträge</dt>
                  <dd className="text-ink-soft [overflow-wrap:anywhere]">
                    {used.length === 0
                      ? address.isDefault
                        ? "Für alle Aufträge ohne eigene Zuordnung"
                        : "Keinem Auftrag zugeordnet"
                      : used.map((order, index) => (
                          <span key={order.id}>
                            {index > 0 && ", "}
                            <Link href={`/auftraege/${order.id}`} className="num underline decoration-line-strong underline-offset-2 hover:text-ink">
                              {order.number}
                            </Link>
                          </span>
                        ))}
                  </dd>
                </dl>
                {editable && (
                  <div className="-ml-2 mt-3 flex flex-wrap items-center gap-1 pt-1">
                    <Dialog trigger={<><Icon name="edit" size={12} /> Bearbeiten</>} triggerClassName="btn btn-quiet btn-sm" triggerLabel={`${address.label} bearbeiten`} title={`${address.label} bearbeiten`} description="Die Änderung gilt für künftige Belege. Ausgestellte Rechnungen bleiben unverändert." wide>
                      <ActionForm action={saveBillingAddressAction} className="grid gap-4 sm:grid-cols-6">
                        <input type="hidden" name="companyId" value={company.id} />
                        <input type="hidden" name="addressId" value={address.id} />
                        <AddressFields address={address} first={false} />
                        <div className="sm:col-span-6">
                          <DialogActions>
                            <SubmitButton pendingLabel="Speichert …">Rechnungsadresse speichern</SubmitButton>
                          </DialogActions>
                        </div>
                      </ActionForm>
                    </Dialog>
                    {!address.isDefault && (
                      <ActionButton action={setDefaultBillingAddressAction} fields={{ companyId: company.id, addressId: address.id }} className="btn btn-quiet btn-sm">
                        Als Standard festlegen
                      </ActionButton>
                    )}
                    {used.length === 0 && (
                      <ActionButton action={deleteBillingAddressAction} fields={{ companyId: company.id, addressId: address.id }} className="btn btn-quiet btn-sm" confirm={`Rechnungsadresse „${address.label}“ entfernen? Ausgestellte Rechnungen behalten ihre Anschrift.`}>
                        <Icon name="trash" size={12} /> Entfernen
                      </ActionButton>
                    )}
                  </div>
                )}
              </li>
            );
          })}
          {addresses.length > 1 && addresses.length % 2 === 1 && <li className="hidden bg-paper lg:block" aria-hidden="true" />}
        </ul>
      )}
    </Section>
  );
}
