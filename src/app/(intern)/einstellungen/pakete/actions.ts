"use server";

import { z } from "zod";
import { formAction } from "@/lib/action";
import { actionUser, type SessionUser } from "@/lib/session";
import { zBool, zId, zNullableText, zOptionalText, zPercent, zQuantity, zText } from "@/lib/validation";
import { addPackageItem, createPackage, duplicatePackage, movePackageItem, removePackageItem, setPackageArchived, updatePackage, updatePackageItem } from "@/server/catalog";

// Aktionen der Pakete. Jede Aktion verlangt das Recht „Leistungen und Preise ändern“
// und ruft danach die Fachfunktion aus `@/server/catalog`.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

const packageShape = { name: zText(120, "Bitte einen Namen angeben."), description: zOptionalText(1000) };
const itemShape = { quantity: zQuantity, discount: zPercent(10000), isOptional: zBool, optionGroup: zNullableText(60) };

export const createPackageAction = formAction(z.object(packageShape), async (data) => {
  const user = await actionUser("catalog.manage");
  const pkg = await createPackage({ name: data.name, description: data.description }, actor(user));
  return { message: `Paket „${pkg.name}“ ist angelegt. Nehmen Sie jetzt die Leistungen auf.`, data: { href: `/einstellungen/pakete/${pkg.id}` } };
});

export const updatePackageAction = formAction(z.object({ packageId: zId, ...packageShape }), async (data) => {
  const user = await actionUser("catalog.manage");
  await updatePackage({ packageId: data.packageId, name: data.name, description: data.description }, actor(user));
  return { message: "Paket gespeichert." };
});

export const duplicatePackageAction = formAction(z.object({ packageId: zId }), async (data) => {
  const user = await actionUser("catalog.manage");
  const copy = await duplicatePackage(data.packageId, actor(user));
  return { message: `„${copy.name}“ ist als Kopie angelegt.`, data: { href: `/einstellungen/pakete/${copy.id}` } };
});

export const archivePackageAction = formAction(z.object({ packageId: zId }), async (data) => {
  const user = await actionUser("catalog.manage");
  const pkg = await setPackageArchived(data.packageId, true, actor(user));
  return { message: `Paket „${pkg.name}“ ist archiviert. Es lässt sich nicht mehr in neue Angebote einfügen.` };
});

export const restorePackageAction = formAction(z.object({ packageId: zId }), async (data) => {
  const user = await actionUser("catalog.manage");
  const pkg = await setPackageArchived(data.packageId, false, actor(user));
  return { message: `Paket „${pkg.name}“ ist wiederhergestellt.` };
});

export const addPackageItemAction = formAction(z.object({ packageId: zId, serviceId: zId, ...itemShape }), async (data) => {
  const user = await actionUser("catalog.manage");
  await addPackageItem({ packageId: data.packageId, serviceId: data.serviceId, quantityMilli: data.quantity, discountBp: data.discount, isOptional: data.isOptional, optionGroup: data.optionGroup }, actor(user));
  return { message: "Position aufgenommen." };
});

export const updatePackageItemAction = formAction(z.object({ itemId: zId, ...itemShape }), async (data) => {
  const user = await actionUser("catalog.manage");
  await updatePackageItem({ itemId: data.itemId, quantityMilli: data.quantity, discountBp: data.discount, isOptional: data.isOptional, optionGroup: data.optionGroup }, actor(user));
  return { message: "Position gespeichert." };
});

export const removePackageItemAction = formAction(z.object({ itemId: zId }), async (data) => {
  const user = await actionUser("catalog.manage");
  const removed = await removePackageItem(data.itemId, actor(user));
  return { message: removed ? `„${removed.service.name}“ ist aus dem Paket entfernt.` : "Die Position war bereits entfernt." };
});

export const movePackageItemAction = formAction(z.object({ itemId: zId, direction: z.enum(["up", "down"]) }), async (data) => {
  await actionUser("catalog.manage");
  await movePackageItem(data.itemId, data.direction === "up" ? -1 : 1);
});
