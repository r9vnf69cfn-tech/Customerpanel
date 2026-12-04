import { redirect } from "next/navigation";
import { requireStaff } from "@/lib/session";
import { visibleSettings } from "./sections";

/** Einstieg: der erste agenturweite Bereich, den die Rolle bearbeiten darf – sonst das eigene Konto. */
export default async function SettingsIndexPage() {
  const user = await requireStaff();
  const groups = visibleSettings(user);
  const first = groups.find((g) => g.title !== "Persönlich")?.entries.find((e) => e.href.startsWith("/einstellungen/") && e.needs);
  redirect(first?.href ?? "/einstellungen/konto");
}
