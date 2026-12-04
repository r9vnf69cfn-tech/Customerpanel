"use server";

import { headers } from "next/headers";
import { z } from "zod";
import { ActionError, formAction } from "@/lib/action";
import { auth } from "@/lib/auth";
import { acceptInvitation, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, requestInvitationRenewal } from "@/server/invitations";

// Aktionen der Einladungsseite. Sie brauchen keine Anmeldung: Der Nachweis ist das Kennzeichen
// aus dem Link, das nur die eingeladene Person per E-Mail erhalten hat. Kennzeichen und Passwort
// erscheinen in keiner Meldung und in keinem Protokoll.

const zToken = z.string({ error: "Diese Einladung ist nicht gültig." }).min(20, "Diese Einladung ist nicht gültig.").max(200, "Diese Einladung ist nicht gültig.");

/** Meldet die eingeladene Person nach dem Festlegen des Passworts gleich an. Schlägt das fehl, bleibt der Weg über die Anmeldeseite. */
async function signIn(email: string, password: string): Promise<boolean> {
  try {
    const requestHeaders = await headers();
    // Eine fremde Sitzung in diesem Browser endet: Ab jetzt gilt das neue Konto.
    await auth.api.signOut({ headers: requestHeaders }).catch(() => undefined);
    const result = await auth.api.signInEmail({ body: { email, password }, headers: requestHeaders });
    return !!(result as { token?: string | null } | null)?.token;
  } catch {
    return false;
  }
}

export const acceptInvitationAction = formAction(
  z.object({
    token: zToken,
    // Passwörter werden unverändert übernommen – kein Kürzen, kein Entfernen von Leerzeichen.
    password: z.string({ error: "Bitte ein Passwort festlegen." }),
    passwordRepeat: z.string({ error: "Bitte das Passwort wiederholen." }),
  }),
  async (data) => {
    if (data.password.length < MIN_PASSWORD_LENGTH) {
      throw new ActionError(`Das Passwort braucht mindestens ${MIN_PASSWORD_LENGTH} Zeichen.`, { password: data.password ? `Noch zu kurz – mindestens ${MIN_PASSWORD_LENGTH} Zeichen.` : "Bitte ein Passwort festlegen." });
    }
    if (data.password.length > MAX_PASSWORD_LENGTH) {
      throw new ActionError(`Das Passwort darf höchstens ${MAX_PASSWORD_LENGTH} Zeichen lang sein.`, { password: `Höchstens ${MAX_PASSWORD_LENGTH} Zeichen.` });
    }
    if (data.password !== data.passwordRepeat) {
      throw new ActionError("Die beiden Eingaben stimmen nicht überein.", { passwordRepeat: data.passwordRepeat ? "Stimmt nicht mit dem Passwort überein." : "Bitte das Passwort wiederholen." });
    }
    const account = await acceptInvitation({ token: data.token, password: data.password });
    if (await signIn(account.email, data.password)) {
      return { redirectTo: account.role === "CLIENT" ? "/portal" : "/heute" };
    }
    // Ohne Sitzung zeigt die Seite danach, dass der Zugang eingerichtet ist, und führt zur Anmeldung.
    return { message: "Ihr Passwort ist festgelegt. Bitte melden Sie sich jetzt an." };
  },
);

export const requestRenewalAction = formAction(z.object({ token: zToken }), async (data) => {
  await requestInvitationRenewal(data.token);
  return { message: "Ihre Bitte ist angekommen." };
});
