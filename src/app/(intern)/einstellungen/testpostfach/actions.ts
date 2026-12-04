"use server";

import { z } from "zod";
import { formAction } from "@/lib/action";
import { actionUser } from "@/lib/session";
import { zId } from "@/lib/validation";
import { redeliverMessage } from "@/server/settings";

/**
 * Stellt eine E-Mail erneut zu. Die Fachfunktion prüft, ob die angemeldete Person die Nachricht
 * lesen darf, und wiederholt ausschließlich den Versand – nie den Vorgang, aus dem sie stammt.
 */
export const redeliverAction = formAction(z.object({ id: zId }), async (data) => {
  const user = await actionUser();
  const result = await redeliverMessage({ id: data.id }, user);
  return { message: result.status === "requeued" ? "Der Versand wird erneut versucht." : "Eine Kopie der E-Mail ist im Versand. Das Original bleibt als Beleg stehen." };
});
