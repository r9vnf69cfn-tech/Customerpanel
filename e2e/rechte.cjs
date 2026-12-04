// Rechteprüfung über direkte Adressen (Abnahme 11).
//   node e2e/rechte.cjs
// Ruft als jede Rolle Seiten, Belege, Dateien und die Suche ab und prüft die Antwort des Servers.
// Liest nur – verändert keine Demodaten.
const { open, go, BASE } = require("./lib.cjs");

const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};

const USERS = {
  inhaberin: "inhaberin@shield-digital.example",
  projektleitung: "projektleitung@shield-digital.example",
  mitarbeit: "mitarbeit@shield-digital.example",
  buchhaltung: "buchhaltung@shield-digital.example",
  freelancer: "freelancer@shield-digital.example",
  kundin: "m.hofstetter@lindgruen-gartenbau.example",
  kundeOhneBudget: "t.reuter@lindgruen-gartenbau.example",
  fremderKunde: "selin@roesterei-morgenrot.example",
};

/** Antwort des Servers ohne Weiterleitungen zu folgen: Status und Ziel einer Umleitung. */
async function fetchStatus(context, url) {
  const response = await context.request.get(BASE + url, { maxRedirects: 0, failOnStatusCode: false });
  const location = response.headers()["location"] ?? "";
  return { status: response.status(), location, body: response.status() === 200 ? await response.text() : "" };
}

/** Links einer Seite, deren Adresse mit dem Präfix beginnt: [{ id, text }]. */
async function linked(page, url, prefix) {
  await go(page, url);
  return page.evaluate((p) => {
    const seen = new Map();
    for (const a of document.querySelectorAll(`a[href^="${p}"]`)) {
      const id = a.getAttribute("href").slice(p.length).split(/[/?#]/)[0];
      if (id && !seen.has(id)) seen.set(id, (a.textContent || "").replace(/\s+/g, " ").trim());
    }
    return [...seen].map(([id, text]) => ({ id, text }));
  }, prefix);
}

/**
 * Beträge im sichtbaren Text – ohne das Werbebudget des Kunden: Das ist kein Preis der Agentur,
 * und wer Kampagnen betreut, muss es kennen. Übersprungen werden die Zeile mit „Werbebudget“ und
 * die drei folgenden (Betrag und Erläuterung stehen oft darunter).
 */
function agencyAmounts(text) {
  const lines = text.split("\n");
  const kept = [];
  let skip = 0;
  for (const line of lines) {
    if (/Werbebudget/i.test(line)) skip = 4;
    if (skip > 0) skip -= 1;
    else kept.push(line);
  }
  return kept.join("\n").match(/\d{1,3}(\.\d{3})*,\d{2}\s?€/g) ?? [];
}

function describe(result) {
  return result.status >= 300 && result.status < 400 ? `${result.status} → ${result.location}` : String(result.status);
}

/** Erwartung: 200 | 403 | 404 | "anmelden" | "portal" | "verwehrt" (403 oder 404) | "kein200". */
function matches(result, expected) {
  if (expected === "anmelden") return result.status >= 300 && result.status < 400 && result.location.includes("/anmelden");
  if (expected === "portal") return result.status >= 300 && result.status < 400 && result.location.includes("/portal");
  if (expected === "verwehrt") return result.status === 403 || result.status === 404;
  if (expected === "kein200") return result.status !== 200;
  return result.status === expected;
}

(async () => {
  // ── Kennungen als Inhaberin einsammeln ────────────────────────────────────
  const owner = await open({ user: USERS.inhaberin });
  const orders = await linked(owner.page, "/auftraege?zustand=alle", "/auftraege/");
  const byNumber = (n) => orders.find((o) => o.text.includes(n))?.id;
  const albers = byNumber("AU-2026-0001");
  const lindgruen = byNumber("AU-2026-0002");
  const morgenrot = byNumber("AU-2026-0003");
  check(!!albers && !!lindgruen && !!morgenrot, "Demodaten: drei Aufträge gefunden");

  const customers = await linked(owner.page, "/kunden", "/kunden/");
  const custLindgruen = customers.find((c) => c.text.includes("Lindgrün"))?.id;
  const custMorgenrot = customers.find((c) => c.text.includes("Morgenrot"))?.id;
  check(!!custLindgruen && !!custMorgenrot, "Demodaten: Kunden gefunden");

  const invoices = await linked(owner.page, "/finanzen/rechnungen?zustand=alle", "/finanzen/rechnungen/");
  const quotes = await linked(owner.page, "/vertrieb/angebote", "/vertrieb/angebote/");
  const lindgruenInvoices = await linked(owner.page, `/auftraege/${lindgruen}/finanzen`, "/finanzen/rechnungen/");
  const morgenrotInvoices = await linked(owner.page, `/auftraege/${morgenrot}/finanzen`, "/finanzen/rechnungen/");
  const albersInvoices = await linked(owner.page, `/auftraege/${albers}/finanzen`, "/finanzen/rechnungen/");
  const lindgruenFiles = await linked(owner.page, `/auftraege/${lindgruen}/dateien`, "/api/dateien/");
  const morgenrotFiles = await linked(owner.page, `/auftraege/${morgenrot}/dateien`, "/api/dateien/");
  check(invoices.length > 0 && quotes.length > 0, `Demodaten: ${invoices.length} Rechnungen, ${quotes.length} Angebote in den Listen`);
  check(lindgruenInvoices.length > 0, "Demodaten: Rechnungen zu Lindgrün");
  check(lindgruenFiles.length > 0 && morgenrotFiles.length > 0, `Demodaten: Dateien (${lindgruenFiles.length} Lindgrün, ${morgenrotFiles.length} Morgenrot)`);
  const fremdeRechnung = (morgenrotInvoices[0] ?? albersInvoices[0])?.id;
  await owner.close();

  const internalPages = ["/heute", "/auftraege", `/auftraege/${lindgruen}`, "/kalender", "/kunden", `/kunden/${custLindgruen}`, "/finanzen", "/vertrieb/angebote", "/einstellungen", "/suche?q=Lindgr%C3%BCn", "/eingang"];

  // ── Ohne Anmeldung ────────────────────────────────────────────────────────
  {
    const anon = await open({});
    for (const url of [...internalPages, "/portal", `/portal/auftraege/${lindgruen}`]) {
      const r = await fetchStatus(anon.context, url);
      check(matches(r, "anmelden"), `ohne Anmeldung ${url}: zur Anmeldung (${describe(r)})`);
    }
    for (const url of [`/api/dateien/${lindgruenFiles[0].id}`, `/api/dokumente/rechnung/${lindgruenInvoices[0].id}`, `/api/dokumente/rechnung/${lindgruenInvoices[0].id}/xml`, "/api/suche?q=Lindgr%C3%BCn"]) {
      const r = await fetchStatus(anon.context, url);
      check(matches(r, "kein200") && !r.body, `ohne Anmeldung ${url}: keine Daten (${describe(r)})`);
    }
    await anon.close();
  }

  // ── Erwartungen je Rolle ──────────────────────────────────────────────────
  const matrix = {
    kundin: [
      ...internalPages.map((url) => [url, "portal"]),
      ["/portal", 200],
      [`/portal/auftraege/${lindgruen}`, 200],
      [`/portal/auftraege/${morgenrot}`, 404],
      [`/portal/auftraege/${albers}`, 404],
      [`/portal/auftraege/${morgenrot}/briefing`, 404],
      [`/portal/auftraege/${morgenrot}/material`, 404],
      ...morgenrotFiles.slice(0, 3).map((f) => [`/api/dateien/${f.id}`, 404]),
      ...morgenrotFiles.slice(0, 1).map((f) => [`/api/dateien/${f.id}?download=1`, 404]),
      ...(fremdeRechnung ? [[`/api/dokumente/rechnung/${fremdeRechnung}`, 404], [`/api/dokumente/rechnung/${fremdeRechnung}/xml`, 404]] : []),
      ["/api/suche?q=Morgenrot", "kein200"],
      ["/api/schnell/optionen", "kein200"],
    ],
    fremderKunde: [
      [`/portal/auftraege/${lindgruen}`, 404],
      [`/portal/auftraege/${lindgruen}/briefing`, 404],
      ...lindgruenFiles.slice(0, 4).map((f) => [`/api/dateien/${f.id}`, 404]),
      ...lindgruenInvoices.slice(0, 2).map((i) => [`/api/dokumente/rechnung/${i.id}`, 404]),
      ["/api/suche?q=Lindgr%C3%BCn", "kein200"],
      [`/kunden/${custLindgruen}`, "portal"],
    ],
    kundeOhneBudget: [
      [`/portal/auftraege/${lindgruen}`, 200],
      // Rechnungen erhält nur, wer dafür benannt ist.
      ...lindgruenInvoices.slice(0, 2).map((i) => [`/api/dokumente/rechnung/${i.id}`, 404]),
    ],
    freelancer: [
      ["/heute", 200],
      ["/auftraege", 200],
      [`/auftraege/${lindgruen}`, 200],
      [`/auftraege/${albers}`, 404],
      [`/auftraege/${morgenrot}`, 404],
      [`/auftraege/${morgenrot}/aufgaben`, 404],
      [`/auftraege/${lindgruen}/finanzen`, "verwehrt"],
      ["/finanzen", 403],
      ["/finanzen/rechnungen", 403],
      ["/vertrieb/angebote", 403],
      ["/einstellungen/leistungen", 403],
      [`/kunden/${custMorgenrot}`, "verwehrt"],
      ...morgenrotFiles.slice(0, 2).map((f) => [`/api/dateien/${f.id}`, 404]),
      ...lindgruenInvoices.slice(0, 1).map((i) => [`/api/dokumente/rechnung/${i.id}`, "verwehrt"]),
      ...quotes.slice(0, 1).map((q) => [`/vertrieb/angebote/${q.id}`, "verwehrt"]),
    ],
    mitarbeit: [
      ["/heute", 200],
      [`/auftraege/${lindgruen}`, 200],
      [`/auftraege/${lindgruen}/finanzen`, "verwehrt"],
      ["/finanzen", 403],
      ["/finanzen/rechnungen", 403],
      ["/finanzen/zahlungen", 403],
      ["/vertrieb/angebote", 403],
      ["/einstellungen/leistungen", 403],
      ["/einstellungen/pakete", 403],
      ...lindgruenInvoices.slice(0, 1).map((i) => [`/api/dokumente/rechnung/${i.id}`, "verwehrt"]),
      ...lindgruenInvoices.slice(0, 1).map((i) => [`/finanzen/rechnungen/${i.id}`, "verwehrt"]),
      ...quotes.slice(0, 1).map((q) => [`/vertrieb/angebote/${q.id}`, "verwehrt"]),
    ],
    buchhaltung: [
      ["/finanzen", 200],
      ["/finanzen/rechnungen", 200],
      ...lindgruenInvoices.slice(0, 1).map((i) => [`/api/dokumente/rechnung/${i.id}`, 200]),
      ["/einstellungen/leistungen", 403],
      ["/vertrieb/angebote", 403],
    ],
    projektleitung: [
      ["/finanzen", 200],
      ["/vertrieb/angebote", 200],
      [`/auftraege/${albers}`, 200],
      ["/einstellungen/leistungen", 403],
      ["/einstellungen/pakete", 403],
    ],
  };

  for (const [role, expectations] of Object.entries(matrix)) {
    const session = await open({ user: USERS[role] });
    for (const [url, expected] of expectations) {
      const r = await fetchStatus(session.context, url);
      check(matches(r, expected), `${role} ${url}: erwartet ${expected}, erhalten ${describe(r)}`);
    }

    if (role === "freelancer") {
      // Liste und Suche zeigen nur den eigenen Auftrag; keine internen Finanzkennzahlen.
      const own = await linked(session.page, "/auftraege?zustand=alle", "/auftraege/");
      check(own.length === 1 && own[0].id === lindgruen, `freelancer sieht in der Auftragsliste genau den eigenen Auftrag (${own.map((o) => o.text.slice(0, 14)).join(" | ")})`);
      await go(session.page, "/suche?q=Morgenrot");
      const text = await session.page.locator("main").innerText();
      check(!/Kaffeerösterei/.test(text), "freelancer findet den fremden Kunden nicht über die Suche");
      const api = await fetchStatus(session.context, "/api/suche?q=Morgenrot");
      check(!/Kaffeer/.test(api.body), "freelancer erhält über die Such-Schnittstelle keinen fremden Kunden");
      for (const tab of ["", "/umfang", "/aufgaben", "/material", "/freigaben", "/dateien", "/verlauf"]) {
        const response = await go(session.page, `/auftraege/${lindgruen}${tab}`);
        if (!response || response.status() !== 200) continue; // Reiter, die es (noch) nicht gibt, prüft die Linkprüfung
        const body = await session.page.locator("main").innerText();
        const amounts = agencyAmounts(body);
        check(amounts.length === 0, `freelancer sieht in „${tab || "/übersicht"}“ keine Preise der Agentur${amounts.length ? ` (${amounts.slice(0, 3).join(", ")})` : ""}`);
      }
    }

    if (role === "mitarbeit") {
      for (const tab of ["", "/umfang", "/verlauf"]) {
        const response = await go(session.page, `/auftraege/${lindgruen}${tab}`);
        if (!response || response.status() !== 200) continue;
        const body = await session.page.locator("main").innerText();
        const amounts = agencyAmounts(body);
        check(amounts.length === 0, `mitarbeit sieht in „${tab || "/übersicht"}“ keine Preise der Agentur${amounts.length ? ` (${amounts.slice(0, 3).join(", ")})` : ""}`);
      }
    }

    if (role === "kundin") {
      await go(session.page, "/portal");
      const text = await session.page.locator("body").innerText();
      check(!/Morgenrot|Albers/.test(text), "kundin sieht im Portal nichts von anderen Kunden");
    }
    await session.close();
  }

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nAlle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
