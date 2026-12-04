"use server";

import { z } from "zod";
import type { ImportInspection } from "@/components/ads/types";
import { assertOrderAccess } from "@/lib/access";
import { ActionError, dataAction, formAction } from "@/lib/action";
import { today } from "@/lib/dates";
import { actionUser, type SessionUser } from "@/lib/session";
import { zBool, zDay, zId, zOptionalInt, zOptionalMoney, zOptionalText, zText } from "@/lib/validation";
import { addAdsAccount, commitImport, deleteMetric, guessMapping, MAX_IMPORT_BYTES, parseCsv, previewImport, saveManualMetric, unlinkAdsAccount, type ImportMapping } from "@/server/ads-data";

// Werbedaten eines Auftrags: Kontozuordnung, Pflege von Hand und CSV-Import. Jede Aktion prüft
// das Recht und den Zugriff auf genau diesen Auftrag; die Fachfunktion prüft zusätzlich, dass
// Leistung und Konto zum Auftrag gehören. Es wird nur in der eigenen Datenbank geschrieben.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });
const zPlatform = z.enum(["GOOGLE_ADS", "META_ADS"]);
const zMapping = z.record(z.string(), z.string().max(200)).transform((value) => value as ImportMapping);
const zCsv = z.string().max(MAX_IMPORT_BYTES + 1024, "Die Datei ist größer als 3 MB.");

export const addAccountAction = formAction(z.object({ orderId: zId, orderItemId: zId, platform: zPlatform, name: zText(120, "Bitte dem Konto einen Namen geben."), externalId: zOptionalText(40) }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, data.orderId);
  const result = await addAdsAccount(data, actor(user));
  return { message: result.linked ? "Konto zugeordnet. Es ist nicht verbunden – Daten kommen aus Import oder Pflege von Hand." : "Das Konto war bereits zugeordnet." };
});

export const unlinkAccountAction = formAction(z.object({ orderId: zId, orderItemId: zId, accountId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, data.orderId);
  await unlinkAdsAccount(data, actor(user));
  return { message: "Zuordnung gelöst. Die Daten des Kontos bleiben erhalten." };
});

const zCount = zOptionalInt(0, 2_000_000_000);

export const saveMetricAction = formAction(
  z.object({ orderId: zId, orderItemId: zId, accountId: zId, date: zDay, entityLabel: zOptionalText(120), impressions: zCount, clicks: zCount, cost: zOptionalMoney, conversions: zCount, conversionValue: zOptionalMoney, reach: zCount }),
  async (data) => {
    const user = await actionUser("tasks.manage");
    await assertOrderAccess(user, data.orderId);
    const result = await saveManualMetric(
      {
        orderId: data.orderId,
        orderItemId: data.orderItemId,
        accountId: data.accountId,
        date: data.date,
        entityLabel: data.entityLabel ?? null,
        values: { impressions: data.impressions, clicks: data.clicks, costCents: data.cost, conversions: data.conversions, conversionValueCents: data.conversionValue, reach: data.reach },
        today: today(),
      },
      actor(user),
    );
    return { message: result.created ? "Tageswert eingetragen." : "Tageswert berichtigt." };
  },
);

export const deleteMetricAction = formAction(z.object({ orderId: zId, orderItemId: zId, accountId: zId, metricId: zId }), async (data) => {
  const user = await actionUser("tasks.manage");
  await assertOrderAccess(user, data.orderId);
  await deleteMetric(data, actor(user));
  return { message: "Eintrag entfernt." };
});

const PREVIEW_ROWS = 40;
const PREVIEW_ERRORS = 100;

/** Prüft eine Datei, ohne etwas zu speichern. Ohne Zuordnung wird sie aus den Spaltennamen vorgeschlagen. */
export const inspectImportAction = dataAction(z.object({ orderId: zId, orderItemId: zId, accountId: zId, fileName: zText(200, "Dateiname fehlt."), text: zCsv, mapping: zMapping.nullable() }), async (data): Promise<{ data: ImportInspection }> => {
  const user = await actionUser("tasks.manage");
  await assertOrderAccess(user, data.orderId);
  const table = parseCsv(data.text);
  const mapping = data.mapping ?? guessMapping(table.headers);
  try {
    const preview = await previewImport({ orderId: data.orderId, orderItemId: data.orderItemId, accountId: data.accountId, fileName: data.fileName, text: data.text, mapping, today: today() });
    return { data: { headers: table.headers, mapping: preview.mapping, mappingError: null, preview: { ...preview, rows: preview.rows.slice(0, PREVIEW_ROWS), errors: preview.errors.slice(0, PREVIEW_ERRORS), moreRows: Math.max(0, preview.rows.length - PREVIEW_ROWS), moreErrors: Math.max(0, preview.errors.length - PREVIEW_ERRORS) } } };
  } catch (error) {
    // Unvollständige Zuordnung ist kein Abbruch: Die Spalten werden gezeigt, der Mensch ordnet zu.
    if (error instanceof ActionError && error.fieldErrors && Object.keys(error.fieldErrors).some((key) => key.startsWith("map_"))) return { data: { headers: table.headers, mapping, preview: null, mappingError: error.message } };
    throw error;
  }
});

/** Übernimmt die geprüfte Datei. Der Server liest sie erneut – maßgeblich ist nie die Vorschau im Browser. */
export const commitImportAction = dataAction(z.object({ orderId: zId, orderItemId: zId, accountId: zId, fileName: zText(200, "Dateiname fehlt."), text: zCsv, mapping: zMapping, skipFailed: zBool }), async (data) => {
  const user = await actionUser("tasks.manage");
  await assertOrderAccess(user, data.orderId);
  const result = await commitImport({ orderId: data.orderId, orderItemId: data.orderItemId, accountId: data.accountId, fileName: data.fileName, text: data.text, mapping: data.mapping, skipFailed: data.skipFailed, today: today() }, actor(user));
  return { data: result };
});
