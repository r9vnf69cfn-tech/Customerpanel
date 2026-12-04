"use server";

import { z } from "zod";
import { portalActor } from "@/lib/access";
import { ActionError, dataAction } from "@/lib/action";
import { portalSaveContent, portalSubmitContent } from "@/server/website";

// Inhalte liefern im Kundenportal. `portalActor` lehnt die Vorschau ab; die Portalfunktionen
// prüfen bei jedem Aufruf, dass der Kontakt den Auftrag sieht, Material liefern darf und die
// Unterseite zu genau diesem Auftrag gehört.

const zKey = z.string().min(1).max(80);

/** Speichert Zwischenstände einer Unterseite und sendet sie auf Wunsch an die Agentur. */
export const saveContentAction = dataAction(
  z.object({
    orderId: zKey,
    pageId: zKey,
    values: z.record(zKey, z.string().max(12000)).default({}),
    files: z.record(zKey, zKey).default({}),
    submit: z.boolean().default(false),
  }),
  async (data) => {
    const viewer = await portalActor();
    const ref = { orderId: data.orderId, pageId: data.pageId };
    if (Object.keys(data.values).length + Object.keys(data.files).length > 60) throw new ActionError("Zu viele Felder auf einmal.");
    for (const [fieldKey, value] of Object.entries(data.values)) await portalSaveContent(viewer, { ...ref, fieldKey, value });
    for (const [fieldKey, fileId] of Object.entries(data.files)) await portalSaveContent(viewer, { ...ref, fieldKey, fileId });
    if (!data.submit) return { message: "Zwischenstand gespeichert.", data: { submitted: 0, missing: [] as string[] } };
    const result = await portalSubmitContent(viewer, ref);
    const rest = result.missing.length ? ` Noch offen: ${result.missing.join(", ")}.` : "";
    return {
      message: result.submitted === 0 ? `Es gab nichts Neues zu senden.${rest}` : `Gesendet – vielen Dank.${rest}`,
      data: { submitted: result.submitted, missing: result.missing },
    };
  },
);
