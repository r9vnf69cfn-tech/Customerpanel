import { isInternal } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { searchAll } from "@/server/search";

// Treffer für die Befehlssuche. Die Suche selbst filtert nach den Rechten des Benutzers;
// Kundenkontakte haben hier keinen Zugriff.
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user) return Response.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isInternal(user)) return Response.json({ error: "Kein Zugriff." }, { status: 403 });
  const q = new URL(request.url).searchParams.get("q") ?? "";
  const groups = await searchAll(user, q, 4);
  return Response.json({ groups }, { headers: { "Cache-Control": "no-store" } });
}
