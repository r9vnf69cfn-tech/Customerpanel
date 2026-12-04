// Führt alle Browserprüfungen in e2e/*.cjs nacheinander aus und fasst das Ergebnis zusammen.
//   node e2e/run.cjs                  alle Prüfungen, vor jeder die Demodaten neu aufbauen
//   node e2e/run.cjs rechte daten     nur die genannten
//   node e2e/run.cjs --ohne-seed      Demodaten nicht neu aufbauen (nur für lesende Prüfungen sinnvoll)
//   node e2e/run.cjs --liste          zeigt, was laufen würde
//
// Viele Prüfungen verändern die Demodaten und erwarten einen frischen Stand. Deshalb läuft vor
// jeder Prüfung der Befehl aus E2E_SEED_CMD (Vorgabe: „npm run db:seed“). ACHTUNG: Der Befehl
// leert die Datenbank aus DATABASE_URL – nie gegen eine Datenbank mit echten Daten ausführen.
// Die Anwendung muss unter E2E_BASE laufen (Vorgabe http://localhost:3000) und dieselbe
// Datenbank verwenden. Ausgaben je Prüfung: e2e/.artifacts/protokoll/<name>.log.
// Rückgabewert 1, sobald eine Prüfung fehlschlägt. Zeitgrenze je Prüfung: E2E_TIMEOUT Sekunden (Vorgabe 900).
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const NOT_A_CHECK = new Set(["lib.cjs", "shot.cjs", "run.cjs"]);
// Prüfungen, die nur lesen – sie brauchen keinen frischen Stand, wenn zuvor nichts verändert wurde.
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const wanted = args.filter((a) => !a.startsWith("--")).map((a) => a.replace(/\.cjs$/, ""));
const SEED_CMD = process.env.E2E_SEED_CMD || "npm run db:seed";
const TIMEOUT = Number(process.env.E2E_TIMEOUT || 900) * 1000;
const BASE = process.env.E2E_BASE || "http://localhost:3000";
const LOGS = path.join(process.env.E2E_OUT || path.join(__dirname, ".artifacts"), "protokoll");

const all = fs.readdirSync(__dirname).filter((f) => f.endsWith(".cjs") && !NOT_A_CHECK.has(f)).map((f) => f.replace(/\.cjs$/, "")).sort();
const unknown = wanted.filter((w) => !all.includes(w));
if (unknown.length) {
  console.error(`Unbekannte Prüfung: ${unknown.join(", ")}. Vorhanden: ${all.join(", ")}`);
  process.exit(2);
}
const checks = wanted.length ? all.filter((c) => wanted.includes(c)) : all;
const withSeed = !flags.has("--ohne-seed");

if (flags.has("--liste")) {
  console.log(`${checks.length} Prüfungen gegen ${BASE}${withSeed ? `, davor jeweils: ${SEED_CMD}` : ", ohne Neuaufbau der Demodaten"}`);
  for (const c of checks) console.log("  " + c);
  process.exit(0);
}

function seed() {
  const result = spawnSync(SEED_CMD, { cwd: ROOT, shell: true, encoding: "utf8", env: process.env });
  if (result.status !== 0) {
    console.error(`Demodaten konnten nicht aufgebaut werden (${SEED_CMD}):\n${(result.stdout || "").slice(-600)}\n${(result.stderr || "").slice(-600)}`);
    return false;
  }
  return true;
}

function run(name) {
  return new Promise((resolve) => {
    const started = Date.now();
    const log = fs.createWriteStream(path.join(LOGS, `${name}.log`));
    const child = spawn(process.execPath, [path.join(__dirname, `${name}.cjs`)], { cwd: ROOT, env: process.env });
    let output = "";
    const take = (chunk) => {
      output += chunk;
      log.write(chunk);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => {
      output += `\nFEHL Zeitgrenze von ${TIMEOUT / 1000} s überschritten`;
      child.kill("SIGKILL");
    }, TIMEOUT);
    child.on("close", (code) => {
      clearTimeout(timer);
      log.end();
      const lines = output.split("\n");
      resolve({ name, code, seconds: Math.round((Date.now() - started) / 1000), ok: lines.filter((l) => /^ok\b/.test(l)).length, failed: lines.filter((l) => /^FEHL/.test(l)), tail: lines.slice(-12).join("\n") });
    });
  });
}

(async () => {
  fs.mkdirSync(LOGS, { recursive: true });
  try {
    const probe = await fetch(BASE + "/anmelden");
    if (!probe.ok) throw new Error(`Antwort ${probe.status}`);
  } catch (error) {
    console.error(`Die Anwendung ist unter ${BASE} nicht erreichbar (${error.message}). Zuerst starten: npm run dev`);
    process.exit(2);
  }
  const results = [];
  for (const name of checks) {
    if (withSeed && !seed()) {
      results.push({ name, code: 1, seconds: 0, ok: 0, failed: ["FEHL Demodaten nicht aufgebaut"], tail: "" });
      break;
    }
    process.stdout.write(`${name} … `);
    const result = await run(name);
    results.push(result);
    const bad = result.code !== 0 || result.failed.length > 0;
    console.log(`${bad ? "FEHL" : "ok"}  (${result.ok} geprüft, ${result.failed.length} fehlgeschlagen, ${result.seconds} s)`);
    for (const line of result.failed.slice(0, 20)) console.log("    " + line);
    if (bad && result.failed.length === 0) console.log(result.tail.split("\n").map((l) => "    " + l).join("\n"));
  }
  // Am Ende wieder ein sauberer Stand, damit die Demo nicht verändert zurückbleibt.
  if (withSeed) seed();
  const bad = results.filter((r) => r.code !== 0 || r.failed.length > 0);
  console.log(`\n${results.length - bad.length} von ${checks.length} Prüfungen ohne Befund${bad.length ? ` – fehlgeschlagen: ${bad.map((r) => r.name).join(", ")}` : ""}. Protokolle: ${LOGS}`);
  process.exit(bad.length || results.length < checks.length ? 1 : 0);
})();
