"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, CheckField, Field, SelectField, Spinner, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Menu, menuItemClass } from "@/components/ui/menu";
import { toast } from "@/components/ui/toast";
import type { ActionResult, FormActionFn } from "@/lib/action-types";
import { addPackageItemAction, archivePackageAction, createPackageAction, duplicatePackageAction, restorePackageAction, updatePackageAction, updatePackageItemAction } from "./actions";

/** Dialog „Paket anlegen“: Name und Beschreibung; die Positionen folgen auf der Paketseite. */
export function CreatePackage({ variant = "primary" }: { variant?: "primary" | "secondary" }) {
  const router = useRouter();
  return (
    <Dialog
      trigger={
        <>
          <Icon name="plus" size={13} /> Paket anlegen
        </>
      }
      triggerClassName={variant === "primary" ? "btn btn-primary" : "btn btn-secondary"}
      title="Paket anlegen"
      description="Ein Paket fügt mehrere Leistungen in einem Schritt in ein Angebot ein. Die Positionen nehmen Sie danach auf."
    >
      <ActionForm
        action={createPackageAction}
        onSuccess={(result) => {
          const href = (result.data as { href?: string } | undefined)?.href;
          if (href) router.push(href);
        }}
        className="grid gap-4"
      >
        <Field label="Name" name="name" required maxLength={120} data-autofocus placeholder="zum Beispiel Website und Betreuung" />
        <TextArea label="Beschreibung" name="description" rows={3} maxLength={1000} hint="Nur intern: hilft bei der Auswahl im Angebot." />
        <DialogActions>
          <SubmitButton pendingLabel="Legt an …">Paket anlegen</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );
}

/** Dialog „Name und Beschreibung ändern“. */
export function EditPackage({ packageId, name, description }: { packageId: string; name: string; description: string }) {
  return (
    <Dialog trigger="Name und Beschreibung ändern" triggerClassName="btn btn-secondary btn-sm" title="Name und Beschreibung ändern">
      <ActionForm action={updatePackageAction} className="grid gap-4">
        <input type="hidden" name="packageId" value={packageId} />
        <Field label="Name" name="name" required maxLength={120} defaultValue={name} data-autofocus />
        <TextArea label="Beschreibung" name="description" rows={3} maxLength={1000} defaultValue={description} hint="Nur intern: hilft bei der Auswahl im Angebot." />
        <DialogActions>
          <SubmitButton pendingLabel="Speichert …">Speichern</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );
}

/** Weitere Aktionen zu einem Paket: duplizieren, archivieren, wiederherstellen. */
export function PackageMenu({ packageId, name, archived, variant = "row" }: { packageId: string; name: string; archived: boolean; variant?: "row" | "file" }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const run = (action: FormActionFn, question?: string) => {
    if (pending) return;
    if (question && !window.confirm(question)) return;
    const formData = new FormData();
    formData.set("packageId", packageId);
    startTransition(async () => {
      let result: ActionResult;
      try {
        result = await action(null, formData);
      } catch {
        result = { ok: false, error: "Die Aktion konnte nicht übertragen werden. Bitte versuchen Sie es erneut." };
      }
      if (!result) return;
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      if (result.message) toast.ok(result.message);
      const href = (result.data as { href?: string } | undefined)?.href;
      if (href) router.push(href);
    });
  };

  return (
    <Menu
      label={`Weitere Aktionen für ${name}`}
      trigger={
        variant === "file" ? (
          <>
            {pending ? <Spinner size={13} /> : <Icon name="more" size={14} />} Weitere Aktionen
          </>
        ) : pending ? (
          <Spinner size={13} />
        ) : (
          <Icon name="more" size={15} />
        )
      }
      triggerClassName={variant === "file" ? "btn btn-quiet btn-sm" : "btn btn-quiet btn-sm btn-icon"}
    >
      {variant === "row" && (
        <Link href={`/einstellungen/pakete/${packageId}`} role="menuitem" className={menuItemClass}>
          <Icon name="edit" size={14} /> Bearbeiten
        </Link>
      )}
      <button type="button" role="menuitem" className={menuItemClass} onClick={() => run(duplicatePackageAction)}>
        <Icon name="copy" size={14} /> Duplizieren
      </button>
      {archived ? (
        <button type="button" role="menuitem" className={menuItemClass} onClick={() => run(restorePackageAction)}>
          <Icon name="refresh" size={14} /> Wiederherstellen
        </button>
      ) : (
        <button
          type="button"
          role="menuitem"
          className={menuItemClass}
          onClick={() => run(archivePackageAction, `Paket „${name}“ archivieren?\n\nEs lässt sich dann nicht mehr in neue Angebote einfügen. Bestehende Angebote bleiben unverändert. Sie können das Paket jederzeit wiederherstellen.`)}
        >
          <Icon name="archive" size={14} /> Archivieren
        </button>
      )}
    </Menu>
  );
}

export interface ServiceChoice {
  id: string;
  name: string;
  domain: string;
  unit: string;
  /** Übliche Menge in deutscher Schreibweise. */
  defaultQuantity: string;
  minQuantity: string | null;
  /** Heutiger Listenpreis als Text, zum Beispiel „4.800,00 € je Pauschal“. */
  price: string | null;
  tiered: boolean;
  variantGroup: string | null;
  optionalByDefault: boolean;
}

export interface ItemValues {
  id: string;
  quantity: string;
  discount: string;
  isOptional: boolean;
  optionGroup: string;
}

/**
 * Position eines Pakets aufnehmen oder ändern. Menge und Rabatt gelten als Vorschlag für das
 * Angebot; der Preis kommt dort aus der Preisliste zum Preisstand des Angebots.
 */
export function PackageItemForm({
  packageId,
  choices,
  item,
  service,
  groups,
}: {
  /** Aufnehmen: Paket und wählbare Leistungen. */
  packageId?: string;
  choices?: { domain: string; services: ServiceChoice[] }[];
  /** Ändern: die Position und ihre Leistung. */
  item?: ItemValues;
  service?: ServiceChoice;
  groups: string[];
}) {
  const listId = useId();
  const all = (choices ?? []).flatMap((g) => g.services);
  const [serviceId, setServiceId] = useState(service?.id ?? "");
  const chosen = service ?? all.find((s) => s.id === serviceId) ?? null;
  const [quantity, setQuantity] = useState(item?.quantity ?? "");
  const [quantityEdited, setQuantityEdited] = useState(!!item);

  const pick = (id: string) => {
    setServiceId(id);
    const next = all.find((s) => s.id === id);
    if (next && !quantityEdited) setQuantity(next.defaultQuantity);
  };

  return (
    <ActionForm action={item ? updatePackageItemAction : addPackageItemAction} className="grid gap-4 sm:grid-cols-2">
      {item ? <input type="hidden" name="itemId" value={item.id} /> : <input type="hidden" name="packageId" value={packageId} />}
      {!item && (
        <SelectField label="Leistung" name="serviceId" value={serviceId} onChange={(e) => pick(e.target.value)} required className="sm:col-span-2" data-autofocus>
          <option value="">Leistung wählen</option>
          {(choices ?? []).map((group) => (
            <optgroup key={group.domain} label={group.domain}>
              {group.services.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </optgroup>
          ))}
        </SelectField>
      )}
      {chosen && (
        <p className="rounded-sm border border-line bg-sheet px-3 py-2 text-sm text-ink-soft sm:col-span-2">
          {chosen.price ? (
            <>
              Listenpreis heute: <span className="num font-medium text-ink">{chosen.price}</span>
              {chosen.tiered && " – mit Mengenstaffel"}.
            </>
          ) : (
            <span className="state state-warn">Heute gilt kein Listenpreis.</span>
          )}{" "}
          Im Angebot gilt der Preis zum Preisstand des Angebots; ein Kundenpreis hat Vorrang.
        </p>
      )}
      <Field
        label={chosen ? `Menge in ${chosen.unit}` : "Menge"}
        name="quantity"
        value={quantity}
        onChange={(e) => {
          setQuantity(e.target.value);
          setQuantityEdited(true);
        }}
        inputMode="decimal"
        required
        data-autofocus={item ? true : undefined}
        hint={chosen?.minQuantity ? `Mindestmenge ${chosen.minQuantity}.` : undefined}
      />
      <Field label="Rabatt in %" name="discount" defaultValue={item?.discount ?? ""} inputMode="decimal" placeholder="0" hint="Erscheint im Angebot als Rabatt auf diese Position." />
      <CheckField
        label="Optionale Position"
        name="isOptional"
        defaultChecked={item?.isOptional ?? false}
        hint={chosen?.optionalByDefault ? "Diese Leistung ist im Katalog bereits als optional angelegt – sie kommt in jedem Fall optional ins Angebot." : "Nicht vorgewählt: Der Kunde entscheidet im Angebot, ob er sie dazubucht."}
        className="sm:col-span-2"
      />
      <Field
        label="Wahlgruppe"
        name="optionGroup"
        defaultValue={item?.optionGroup ?? ""}
        maxLength={60}
        list={listId}
        placeholder={chosen?.variantGroup ?? "zum Beispiel Wartung"}
        hint={
          chosen?.variantGroup
            ? `Positionen derselben Gruppe sind Alternativen: Der Kunde wählt genau eine. Leer: die Gruppe „${chosen.variantGroup}“ aus dem Katalog.`
            : "Positionen derselben Gruppe sind Alternativen: Der Kunde wählt genau eine. Leer: keine Gruppe."
        }
        className="sm:col-span-2"
      />
      <datalist id={listId}>
        {groups.map((g) => (
          <option key={g} value={g} />
        ))}
      </datalist>
      <div className="sm:col-span-2">
        <DialogActions>
          <SubmitButton pendingLabel={item ? "Speichert …" : "Nimmt auf …"}>{item ? "Position speichern" : "Position aufnehmen"}</SubmitButton>
        </DialogActions>
      </div>
    </ActionForm>
  );
}
