// Abnahme 15: die fünf Kernansichten auf Desktop und Smartphone anhand der Demodaten.
//   node e2e/kernansichten.cjs [ordner-für-bilder]
// Liest nur – verändert keine Demodaten.
//
// Je Ansicht und Breite: Antwort 200, kein waagerechtes Scrollen, keine Fehler in der Konsole,
// keine Platzhalter im Text. Am Desktop: Tastaturweg mit sichtbarem Fokus, Dialog mit
// Startfokus und Escape. Dazu leere Zustände, lange Inhalte und ein PDF über mehrere Seiten.
const { open, go, shot, overflowX, BASE } = require("./lib.cjs");

const OUT = process.argv[2] || null;
const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};

const OWNER = "inhaberin@shield-digital.example";
const CLIENT = "m.hofstetter@lindgruen-gartenbau.example";
const NEW_CLIENT = "c.wessel@hotel-seeblick.example";
/** Demokunde mit überlangem Namen, langer Anschrift und einem Angebot mit vielen Positionen (prisma/seed/demo.ts). */
const LONG_NAME = "Rheinische Gesellschaft";

const PLACEHOLDERS = /\bundefined\b|\bNaN\b|\[object Object\]|Invalid Date/;

/** Erster Verweis der Seite, dessen Adresse mit `prefix` beginnt und danach eine Kennung trägt. */
async function firstLink(page, url, prefix, containing) {
  await go(page, url);
  return page.evaluate(
    ({ prefix, containing }) => {
      for (const a of document.querySelectorAll(`main a[href^="${prefix}"]`)) {
        const href = a.getAttribute("href");
        const rest = href.slice(prefix.length);
        if (!rest || rest.includes("/") || rest.startsWith("neu") || rest.startsWith("?")) continue;
        if (containing && !(a.closest("tr, li, article, div")?.textContent ?? "").includes(containing)) continue;
        return href;
      }
      return null;
    },
    { prefix, containing: containing ?? null },
  );
}

/** Lädt eine Ansicht und prüft, was für jede Ansicht gilt. */
async function view(session, label, url, name) {
  session.errors.length = 0;
  const response = await go(session.page, url);
  const status = response ? response.status() : 0;
  check(status === 200, `${label}: Antwort 200 (${status})`);
  if (status !== 200) return false;
  const overflow = await overflowX(session.page);
  check(overflow.length === 0, `${label}: kein waagerechtes Scrollen${overflow.length ? ` – ${overflow.slice(0, 3).join("; ")}` : ""}`);
  const text = await session.page.locator("body").innerText();
  const placeholder = text.match(PLACEHOLDERS);
  check(!placeholder, `${label}: keine Platzhalter im Text${placeholder ? ` – „${placeholder[0]}“` : ""}`);
  check((await session.page.locator("h1").count()) >= 1, `${label}: Überschrift vorhanden`);
  check(session.errors.length === 0, `${label}: keine Fehler in der Konsole${session.errors.length ? ` – ${session.errors[0].slice(0, 160)}` : ""}`);
  if (OUT && name) await shot(session.page, `${OUT}/${name}.png`);
  return true;
}

/** Geht mit Tab durch die Seite: Jede Station ist sichtbar und zeigt ihren Fokus. */
async function keyboard(session, label, stops = 24) {
  const page = session.page;
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  const seen = [];
  const weak = [];
  for (let i = 0; i < stops; i++) {
    await page.keyboard.press("Tab");
    const info = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const outline = style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0;
      const shadow = style.boxShadow !== "none";
      return {
        name: `${el.tagName.toLowerCase()} „${(el.getAttribute("aria-label") || el.textContent || el.getAttribute("name") || "").trim().replace(/\s+/g, " ").slice(0, 40)}“`,
        visible: rect.width > 0 && rect.height > 0,
        focus: outline || shadow,
      };
    });
    if (!info) continue;
    seen.push(info.name);
    if (!info.visible || !info.focus) weak.push(info.name);
  }
  check(seen.length >= Math.min(stops, 8), `${label}: per Tastatur erreichbar (${seen.length} Stationen)`);
  check((seen[0] || "").includes("Zum Inhalt springen"), `${label}: erste Station ist „Zum Inhalt springen“`);
  check(weak.length === 0, `${label}: jede Station zeigt ihren Fokus${weak.length ? ` – ohne: ${[...new Set(weak)].slice(0, 4).join(", ")}` : ""}`);
}

/** Seitenzahl eines PDFs anhand seiner Seitenobjekte. */
function pdfPages(buffer) {
  return (buffer.toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g) || []).length;
}

(async () => {
  // ── Kennungen aus den Demodaten ──────────────────────────────────────────
  const owner = await open({ user: OWNER, viewport: "desktop" });
  const orderHref = await firstLink(owner.page, "/auftraege?q=AU-2026-0002", "/auftraege/", "AU-2026-0002");
  check(!!orderHref, "Demodaten: Auftrag AU-2026-0002 gefunden");
  const approvalHref = orderHref ? await firstLink(owner.page, `${orderHref}/freigaben`, `${orderHref}/freigaben/`) : null;
  check(!!approvalHref, "Demodaten: eine Freigabe im Auftrag gefunden");
  const quoteHref = await firstLink(owner.page, "/vertrieb/angebote", "/vertrieb/angebote/");
  check(!!quoteHref, "Demodaten: ein Angebot gefunden");
  const invoiceHref = await firstLink(owner.page, "/finanzen/rechnungen", "/finanzen/rechnungen/");
  check(!!invoiceHref, "Demodaten: eine Rechnung gefunden");
  await owner.close();

  const internal = [
    ["Heute", "/heute", "heute"],
    ["Auftragsakte", orderHref, "auftragsakte"],
    ["Freigabecenter", orderHref && `${orderHref}/freigaben`, "freigaben"],
    ["Freigabe mit Versionen", approvalHref, "freigabe"],
    ["Angebotseditor", quoteHref, "angebot"],
    ["Rechnungseditor", invoiceHref, "rechnung"],
  ].filter(([, url]) => !!url);

  // ── Agentur: Desktop mit Tastatur, danach Smartphone ─────────────────────
  for (const viewport of ["desktop", "phone"]) {
    const session = await open({ user: OWNER, viewport });
    for (const [label, url, name] of internal) {
      const ok = await view(session, `${label} (${viewport === "desktop" ? "1440" : "390"} px)`, url, `${name}-${viewport}`);
      if (ok && viewport === "desktop") await keyboard(session, label);
    }
    if (viewport === "desktop") {
      // Dialog über die Tastatur: Schnellerfassung öffnen, Startfokus im Dialog, Escape schließt.
      const page = session.page;
      await go(page, "/heute");
      await page.focus("button[aria-label='Schnell erfassen']");
      await page.keyboard.press("Enter");
      await page.waitForSelector("[role=menuitem]", { timeout: 5000 }).catch(() => null);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      const opened = await page.waitForSelector("dialog.dialog[open]", { timeout: 8000 }).then(() => true, () => false);
      check(opened, "Dialog: Schnellerfassung öffnet sich über die Tastatur");
      if (opened) {
        await page.waitForFunction(() => !!document.querySelector("dialog.dialog[open] form"), null, { timeout: 8000 }).catch(() => null);
        await page.waitForTimeout(200);
        const inside = await page.evaluate(() => !!document.activeElement && !!document.activeElement.closest("dialog[open]") && document.activeElement !== document.querySelector("dialog[open]"));
        check(inside, "Dialog: Der Fokus steht im ersten Feld des Dialogs");
        await page.keyboard.press("Escape");
        const closed = await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 5000 }).then(() => true, () => false);
        check(closed, "Dialog: Escape schließt ihn");
      }
    }
    await session.close();
  }

  // ── Kundenportal: zuerst Smartphone ──────────────────────────────────────
  for (const viewport of ["phone", "desktop"]) {
    const session = await open({ user: CLIENT, viewport });
    const width = viewport === "desktop" ? "1440" : "390";
    await view(session, `Portal Start (${width} px)`, "/portal", `portal-${viewport}`);
    if (viewport === "phone") {
      // Die nächste Handlung steht oben: erste Schaltfläche oder erster Verweis im Hauptbereich liegt im ersten Bildschirm.
      const top = await session.page.evaluate(() => {
        const el = document.querySelector("main a.btn, main button.btn, main a[href^='/portal/']");
        return el ? Math.round(el.getBoundingClientRect().top + window.scrollY) : null;
      });
      check(top !== null && top < 844, `Portal Start (390 px): die nächste Handlung steht im ersten Bildschirm${top === null ? " – keine gefunden" : ` (bei ${top} px)`}`);
    }
    const portalOrder = await firstLink(session.page, "/portal", "/portal/auftraege/");
    if (portalOrder) await view(session, `Portal Auftrag (${width} px)`, portalOrder, `portal-auftrag-${viewport}`);
    const portalApproval = await firstLink(session.page, "/portal", "/portal/freigaben/");
    check(!!portalApproval || !!portalOrder, `Portal (${width} px): Auftrag oder Freigabe vom Start aus erreichbar`);
    if (portalApproval) await view(session, `Portal Freigabe (${width} px)`, portalApproval, `portal-freigabe-${viewport}`);
    if (viewport === "desktop") await keyboard(session, "Portal", 12);
    await session.close();
  }

  // ── Leere Zustände ───────────────────────────────────────────────────────
  {
    const session = await open({ user: OWNER, viewport: "phone" });
    for (const [label, url, words] of [
      ["Aufträge ohne Treffer", "/auftraege?q=zzqqxx", /Kein|keine|Nichts/],
      ["Kunden ohne Treffer", "/kunden?q=zzqqxx", /Kein|keine|Nichts/],
      ["Suche ohne Treffer", "/suche?q=zzqqxx", /Kein|keine|Nichts/],
    ]) {
      if (await view(session, `${label} (390 px)`, url, null)) {
        const text = await session.page.locator("main").innerText();
        check(words.test(text), `${label}: sagt, dass nichts gefunden wurde`);
      }
    }
    await session.close();
    const fresh = await open({ user: NEW_CLIENT, viewport: "phone" });
    await view(fresh, "Portal eines Kunden ohne laufenden Auftrag (390 px)", "/portal", OUT ? "portal-leer-phone" : null);
    await fresh.close();
  }

  // ── Lange Inhalte und PDF über mehrere Seiten ────────────────────────────
  {
    const session = await open({ user: OWNER, viewport: "phone" });
    const customer = await firstLink(session.page, `/kunden?q=${encodeURIComponent(LONG_NAME)}`, "/kunden/", LONG_NAME);
    check(!!customer, `Demodaten: Kunde mit langem Namen („${LONG_NAME} …“) gefunden`);
    if (customer) {
      await view(session, "Kundenakte mit langem Namen (390 px)", customer, "lang-kunde-phone");
      const quote = await firstLink(session.page, `/vertrieb/angebote?q=${encodeURIComponent(LONG_NAME)}`, "/vertrieb/angebote/", LONG_NAME);
      check(!!quote, "Demodaten: Angebot mit vielen Positionen gefunden");
      if (quote) {
        await view(session, "Angebot mit vielen Positionen (390 px)", quote, "lang-angebot-phone");
        const pdfHref = await session.page.evaluate(() => document.querySelector("a[href^='/api/dokumente/angebot/']")?.getAttribute("href") ?? null);
        check(!!pdfHref, "Angebot: Verweis auf das PDF vorhanden");
        if (pdfHref) {
          const response = await session.context.request.get(BASE + pdfHref);
          const body = await response.body();
          const pages = pdfPages(body);
          check(response.status() === 200 && body.subarray(0, 5).toString() === "%PDF-", "PDF: wird ausgeliefert");
          check(pages >= 2, `PDF: läuft über mehrere Seiten (${pages})`);
        }
      }
    }
    await session.close();
    const wide = await open({ user: OWNER, viewport: "desktop" });
    if (customer) await view(wide, "Kundenakte mit langem Namen (1440 px)", customer, "lang-kunde-desktop");
    await view(wide, "Kundenliste (1440 px)", "/kunden", null);
    await view(wide, "Auftragsliste (1440 px)", "/auftraege", null);
    await wide.close();
  }

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen:\n- ${failures.join("\n- ")}` : "\nAlle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
