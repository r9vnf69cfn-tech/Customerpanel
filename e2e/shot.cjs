// Bildschirmfoto einer Seite.
//   node e2e/shot.cjs <benutzer-e-mail|-> <adresse> <ausgabe.png> [desktop|tablet|phone] [ausschnitt]
// „ausschnitt“ = nur der sichtbare Bereich statt der ganzen Seite.
const { open, go, shot, overflowX } = require("./lib.cjs");

(async () => {
  const [user, url, out, viewport = "desktop", mode] = process.argv.slice(2);
  if (!url || !out) {
    console.error("Aufruf: node e2e/shot.cjs <benutzer|-> <adresse> <ausgabe.png> [desktop|tablet|phone] [ausschnitt]");
    process.exit(2);
  }
  const session = await open({ user: user === "-" ? undefined : user, viewport });
  const response = await go(session.page, url);
  const file = await shot(session.page, out, { fullPage: mode !== "ausschnitt" });
  console.log(`${response ? response.status() : "?"} ${session.page.url()} → ${file}`);
  const overflow = await overflowX(session.page);
  if (overflow.length) console.log("ÜBERLAUF:\n  " + overflow.join("\n  "));
  if (session.errors.length) console.log("FEHLER:\n  " + session.errors.slice(0, 8).join("\n  "));
  await session.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
