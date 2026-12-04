import { db } from "@/lib/db";
import { resetDatabase, seedBase, type BaseData } from "../prisma/seed/base";
import { createCustomer, draftMainQuote, MAIN_CUSTOMER, sendAndAccept, type Customer } from "../prisma/seed/scenario";

export { db };

/** Frische Datenbank mit Stammdaten. */
export async function freshBase(): Promise<BaseData> {
  await resetDatabase();
  return seedBase();
}

export interface MainOrder {
  base: BaseData;
  customer: Customer;
  orderId: string;
  versionId: string;
}

/** Hauptkunde mit angenommenem Angebot: Website, Google-Ads-Betreuung, Werbebudget (ohne Optionen). */
export async function mainOrder(base: BaseData, chosenOptional: string[] = []): Promise<MainOrder> {
  const customer = await createCustomer({ ...MAIN_CUSTOMER, accountManagerId: base.users.lead.id });
  const draft = await draftMainQuote(base, customer);
  const order = await sendAndAccept(base, customer, draft, chosenOptional);
  return { base, customer, orderId: order.id, versionId: draft.versionId };
}

export function actor(user: { id: string; name: string }) {
  return { userId: user.id, label: user.name };
}
