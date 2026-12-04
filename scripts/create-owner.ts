// Erstes Inhaberkonto einer Produktivinstallation: `npm run owner -- "Vorname Nachname" name@firma.de`
// Das Passwort kommt aus der Umgebungsvariable OWNER_PASSWORD (nicht als Argument, damit es in
// keiner Befehlshistorie steht). Legt nur an, solange es noch kein Inhaberkonto gibt.
import { db } from "@/lib/db";
import { MIN_PASSWORD_LENGTH } from "@/server/invitations";
import { createUserWithPassword } from "@/server/users";

async function main() {
  const [name, email] = process.argv.slice(2);
  const password = process.env.OWNER_PASSWORD ?? "";
  if (!name || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Aufruf: OWNER_PASSWORD=… npm run owner -- "Vorname Nachname" name@firma.de');
  if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`OWNER_PASSWORD braucht mindestens ${MIN_PASSWORD_LENGTH} Zeichen.`);
  if ((await db.user.count({ where: { role: "OWNER" } })) > 0) throw new Error("Es gibt bereits ein Inhaberkonto. Weitere Konten entstehen über Einstellungen → Benutzer.");
  const user = await createUserWithPassword({ name, email: email.toLowerCase(), password, role: "OWNER" });
  console.log(`Inhaberkonto für ${user.email} angelegt. Bitte anmelden und unter „Mein Konto“ den zweiten Schritt einrichten.`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
