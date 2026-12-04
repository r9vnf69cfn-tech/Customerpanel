// Stammdaten für Demo und Tests: Agentur, Benutzer je Rolle, Leistungskatalog mit Preisen,
// Arbeitsvorlagen, E-Mail-Vorlagen, Regeln. Ausschließlich fiktive Angaben.
import { db } from "@/lib/db";
import { day } from "@/lib/dates";
import { ensureDefaultRules } from "@/server/automation";
import type { TemplateDefinition, PaymentPlanStep, DeliverableDef } from "@/server/template-types";
import { createUserWithPassword } from "@/server/users";
import type { Prisma, Role, ServiceDomain } from "@/generated/prisma/client";

export const DEMO_PASSWORD = "ShieldDemo!2026";

/** Leert alle Tabellen. Im Produktivbetrieb nur mit ausdrücklicher Bestätigung. */
export async function resetDatabase(): Promise<void> {
  if ((process.env.APP_MODE ?? "test") === "live" && process.env.SEED_FORCE !== "1") {
    throw new Error("Die Datenbank läuft im Produktivbetrieb (APP_MODE=live). Demodaten würden alle Daten löschen. Zum Erzwingen: SEED_FORCE=1.");
  }
  await db.$executeRawUnsafe(`
    DO $$ DECLARE r RECORD; BEGIN
      FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations') LOOP
        EXECUTE 'TRUNCATE TABLE "' || r.tablename || '" CASCADE';
      END LOOP;
    END $$;`);
}

const COMPANY_QUESTIONS: TemplateDefinition["briefing"][number] = {
  key: "unternehmen",
  title: "Ihr Unternehmen",
  description: "Diese Angaben nutzen wir für alle Leistungen. Sie müssen sie nur einmal machen.",
  questions: [
    { key: "company_summary", factKey: "company.summary", label: "Was macht Ihr Unternehmen – in zwei, drei Sätzen?", type: "textarea", required: true, example: "Wir planen und bauen Privatgärten im Raum Bonn, vom Entwurf bis zur Pflege." },
    { key: "target_group", factKey: "company.target_group", label: "Wen möchten Sie erreichen?", help: "Je genauer, desto besser: Wer kauft, wer entscheidet, aus welcher Region?", type: "textarea", required: true },
    { key: "competitors", factKey: "company.competitors", label: "Welche Wettbewerber sollten wir kennen?", type: "textarea", required: false },
    { key: "tonality", factKey: "brand.tonality", label: "Wie sollen Texte klingen?", type: "select", options: ["Sachlich", "Persönlich", "Humorvoll", "Hochwertig"], required: true },
  ],
};

export const TEMPLATES: { key: string; name: string; domain: ServiceDomain; description: string; definition: TemplateDefinition }[] = [
  {
    key: "website",
    name: "Website-Projekt",
    domain: "WEBSITE",
    description: "Vom Kickoff über Design und Inhalte bis zu Launch und Übergabe.",
    definition: {
      briefing: [
        COMPANY_QUESTIONS,
        {
          key: "website",
          title: "Ihre neue Website",
          questions: [
            { key: "website_goal", label: "Was soll die Website vor allem erreichen?", type: "select", options: ["Anfragen gewinnen", "Bewerbungen erhalten", "Leistungen zeigen", "Informieren"], required: true },
            { key: "existing_site", label: "Gibt es bereits eine Website?", type: "yesno", required: true },
            { key: "existing_url", label: "Unter welcher Adresse?", type: "url", required: true, dependsOn: { key: "existing_site", equals: ["ja"] }, example: "https://www.beispiel.example" },
            { key: "keep_content", label: "Was soll von der bisherigen Website übernommen werden?", type: "textarea", required: false, dependsOn: { key: "existing_site", equals: ["ja"] } },
            { key: "liked_sites", label: "Welche Websites gefallen Ihnen – und warum?", type: "textarea", required: false },
            { key: "domain_owner", label: "Wer verwaltet Ihre Domain?", help: "Wir brauchen kein Passwort – nur die Angabe, wer uns einen Zugang einrichten kann.", type: "select", options: ["Wir selbst", "Bisherige Agentur", "IT-Dienstleister", "Weiß ich nicht"], required: true },
            { key: "logo_file", factKey: "brand.logo", label: "Ihr Logo", help: "Am besten als Vektordatei (SVG oder PDF).", type: "file", required: true },
            { key: "form_recipient", label: "An welche E-Mail-Adresse sollen Anfragen aus dem Kontaktformular gehen?", type: "text", required: true, example: "anfrage@beispiel.example" },
          ],
        },
      ],
      materials: [
        { key: "logo", factKey: "brand.logo", title: "Logo", description: "Am besten als Vektordatei (SVG oder PDF).", required: true, milestoneKey: "launch", neededOffsetDays: 8 },
        { key: "photos", title: "Fotos von Team und Projekten", description: "Mindestens zehn Bilder in hoher Auflösung.", required: true, milestoneKey: "design", neededOffsetDays: 8 },
        { key: "texts", title: "Texte je Unterseite", description: "Stichpunkte genügen – wir formulieren aus.", required: true, milestoneKey: "content", neededOffsetDays: 18 },
        { key: "legal", title: "Angaben für Impressum und Datenschutz", required: true, milestoneKey: "launch", neededOffsetDays: 30 },
      ],
      access: [
        { kind: "DOMAIN", label: "Zugang zur Domainverwaltung", required: true },
        { kind: "GA4", label: "Google Analytics (falls vorhanden)", required: false },
      ],
      milestones: [
        { key: "kickoff", title: "Kickoff", offsetDays: 3, customerVisible: true },
        { key: "structure", title: "Struktur festgelegt", offsetDays: 5, customerVisible: true },
        { key: "design", title: "Design freigegeben", offsetDays: 15, customerVisible: true },
        { key: "content", title: "Inhalte vollständig", offsetDays: 22, customerVisible: true },
        { key: "build", title: "Umsetzung abgeschlossen", offsetDays: 32, customerVisible: false },
        { key: "acceptance", title: "Abnahme", offsetDays: 36, customerVisible: true },
        { key: "launch", title: "Launch", offsetDays: 40, customerVisible: true },
        { key: "handover", title: "Übergabe", offsetDays: 42, customerVisible: true },
      ],
      tasks: [
        { key: "kickoff_call", title: "Kickoff-Termin durchführen", role: "LEAD", offsetDays: 3, estimateMinutes: 90, milestoneKey: "kickoff", customerVisible: true },
        { key: "sitemap", title: "Seitenstruktur festlegen", role: "LEAD", offsetDays: 5, estimateMinutes: 120, needsBriefing: true, dependsOn: ["kickoff_call"] },
        { key: "design_draft", title: "Design der Startseite entwerfen", role: "UNASSIGNED", offsetDays: 10, estimateMinutes: 480, milestoneKey: "design", dependsOn: ["sitemap"] },
        { key: "design_approval", title: "Design zur Freigabe vorlegen", role: "LEAD", offsetDays: 13, estimateMinutes: 45, milestoneKey: "design", dependsOn: ["design_draft"], customerVisible: true },
        { key: "content_collect", title: "Inhalte der Unterseiten zusammenstellen", role: "LEAD", offsetDays: 20, estimateMinutes: 240, milestoneKey: "content", blockedByMaterial: ["texts", "photos"] },
        { key: "build_pages", title: "Unterseiten umsetzen", role: "UNASSIGNED", offsetDays: 30, estimateMinutes: 1200, milestoneKey: "build", dependsOn: ["design_approval", "content_collect"] },
        { key: "seo_basics", title: "Seitentitel und Beschreibungen setzen", role: "UNASSIGNED", offsetDays: 31, estimateMinutes: 120, milestoneKey: "build", dependsOn: ["build_pages"] },
        { key: "launch_check", title: "Launch-Prüfliste abarbeiten", role: "LEAD", offsetDays: 38, estimateMinutes: 180, milestoneKey: "launch", dependsOn: ["build_pages"], blockedByAccess: ["DOMAIN"], checklist: ["Formulare getestet", "Weiterleitungen eingerichtet", "Rechtstexte eingebunden"] },
        { key: "go_live", title: "Website live schalten", role: "LEAD", offsetDays: 40, estimateMinutes: 60, milestoneKey: "launch", dependsOn: ["launch_check"], blockedByMaterial: ["legal"], customerVisible: true },
        { key: "handover", title: "Übergabe und Einweisung", role: "LEAD", offsetDays: 42, estimateMinutes: 90, dependsOn: ["go_live"], customerVisible: true },
      ],
      checklists: [
        {
          key: "launch",
          title: "Launch-Prüfliste",
          items: [
            { key: "forms", title: "Kontaktformular sendet an die richtige Adresse" },
            { key: "redirects", title: "Weiterleitungen der alten Adressen eingerichtet" },
            { key: "ssl", title: "SSL-Zertifikat aktiv, keine gemischten Inhalte" },
            { key: "legal", title: "Impressum und Datenschutzerklärung eingebunden" },
            { key: "consent", title: "Einwilligung für Tracking funktioniert" },
            { key: "mobile", title: "Darstellung auf Smartphone und Tablet geprüft" },
            { key: "speed", title: "Ladezeit der Startseite geprüft" },
            { key: "404", title: "Fehlerseite vorhanden" },
            { key: "backup", title: "Sicherung vor dem Umschalten angelegt" },
            { key: "favicon", title: "Favicon und Vorschaubild gesetzt" },
            { key: "links", title: "Interne und externe Links geprüft" },
            { key: "domain", title: "Domainumschaltung vorbereitet (DNS, Zeitfenster, Ansprechperson)" },
            { key: "customer_approval", title: "Kundenfreigabe für den Launch liegt vor" },
          ],
        },
      ],
      recurringTasks: [],
      pageFields: [
        { key: "headline", label: "Überschrift", type: "text", required: true, example: "Gärten, die bleiben" },
        { key: "intro", label: "Einleitung", type: "longtext", required: true },
        { key: "body", label: "Inhalt", type: "longtext", required: false },
        { key: "image", label: "Bild", type: "image", required: false },
        { key: "cta", label: "Handlungsaufforderung", type: "text", required: false, example: "Beratungstermin vereinbaren" },
      ],
      approval: { reminderDays: 2, note: "Mit der Freigabe bestätigen Sie den Entwurf als Grundlage für die Umsetzung. Spätere Änderungen daran zählen als Korrekturschleife." },
      portalIntro: "Hier sehen Sie, was wir für Ihre Website als Nächstes von Ihnen brauchen und wann welcher Schritt ansteht.",
    },
  },
  {
    key: "google-ads",
    name: "Google Ads Betreuung",
    domain: "GOOGLE_ADS",
    description: "Kontozugang, Conversion-Messung, Kampagnenplan und die monatliche Betreuung.",
    definition: {
      briefing: [
        COMPANY_QUESTIONS,
        {
          key: "google_ads",
          title: "Google Ads",
          questions: [
            { key: "ads_goal", label: "Was soll Google Ads bringen?", type: "select", options: ["Anfragen über das Formular", "Anrufe", "Verkäufe im Shop", "Bekanntheit in der Region"], required: true },
            { key: "ads_regions", label: "In welchen Orten oder Regionen sollen die Anzeigen erscheinen?", type: "textarea", required: true, example: "Bonn, Rhein-Sieg-Kreis, Köln-Süd" },
            { key: "ads_services", label: "Welche Leistungen sollen beworben werden – und welche nicht?", type: "textarea", required: true },
            { key: "ads_account", label: "Gibt es bereits ein Google-Ads-Konto?", type: "yesno", required: true },
            { key: "ads_account_id", label: "Kundennummer des Kontos", help: "Zehn Ziffern, oben rechts im Konto. Kein Passwort – den Zugriff richten Sie per Einladung ein.", type: "text", required: false, dependsOn: { key: "ads_account", equals: ["ja"] }, example: "123-456-7890" },
            { key: "lead_value", label: "Was ist Ihnen eine qualifizierte Anfrage ungefähr wert?", type: "number", required: false },
          ],
        },
      ],
      materials: [],
      access: [
        { kind: "GOOGLE_ADS", label: "Google-Ads-Konto (Verwaltungszugriff per Einladung)", required: true },
        { kind: "GA4", label: "Google Analytics 4", required: true },
        { kind: "TAG_MANAGER", label: "Google Tag Manager", required: false },
      ],
      milestones: [
        { key: "access", title: "Zugänge vollständig", offsetDays: 5, customerVisible: true },
        { key: "tracking", title: "Conversion-Messung geprüft", offsetDays: 10, customerVisible: true },
        { key: "go", title: "Kampagnen startklar", offsetDays: 15, customerVisible: true },
      ],
      tasks: [
        { key: "request_access", title: "Kontozugriff anfragen und prüfen", role: "LEAD", offsetDays: 2, estimateMinutes: 30, milestoneKey: "access" },
        { key: "tracking_check", title: "Conversion-Messung prüfen", role: "LEAD", offsetDays: 8, estimateMinutes: 120, milestoneKey: "tracking", blockedByAccess: ["GOOGLE_ADS", "GA4"] },
        { key: "structure", title: "Kampagnenstruktur planen", role: "LEAD", offsetDays: 10, estimateMinutes: 180, milestoneKey: "go", needsBriefing: true },
        { key: "ad_copy", title: "Anzeigentexte schreiben", role: "UNASSIGNED", offsetDays: 12, estimateMinutes: 150, milestoneKey: "go", dependsOn: ["structure"] },
        { key: "plan_approval", title: "Kampagnenplan zur Freigabe vorlegen", role: "LEAD", offsetDays: 13, estimateMinutes: 30, milestoneKey: "go", dependsOn: ["ad_copy"], customerVisible: true },
        { key: "account_setup", title: "Freigegebenen Plan im Google-Ads-Konto anlegen", description: "Die Einrichtung geschieht im Werbekonto selbst. Das Panel veröffentlicht keine Anzeigen.", role: "LEAD", offsetDays: 15, estimateMinutes: 180, milestoneKey: "go", dependsOn: ["plan_approval", "tracking_check"], blockedByAccess: ["GOOGLE_ADS"] },
      ],
      checklists: [],
      recurringTasks: [
        { key: "search_terms", title: "Suchbegriffe prüfen und ausschließen", dayOfPeriod: 5, estimateMinutes: 60 },
        { key: "budget_check", title: "Budget und Gebote prüfen", dayOfPeriod: 12, estimateMinutes: 45 },
        { key: "ad_tests", title: "Anzeigentests auswerten", dayOfPeriod: 18, estimateMinutes: 60 },
        { key: "report", title: "Monatsbericht vorbereiten", dayOfPeriod: 25, estimateMinutes: 60, checklist: ["Zahlen importiert und geprüft", "Maßnahmen beschrieben", "Nächste Schritte abgestimmt"] },
      ],
      pageFields: [],
      approval: { reminderDays: 2, note: "Nach Ihrer Freigabe richten wir die Kampagnen im Konto ein. Budgetänderungen stimmen wir jeweils gesondert mit Ihnen ab." },
      portalIntro: "Hier sehen Sie, was für Ihre Google-Ads-Betreuung ansteht und was wir von Ihnen brauchen.",
    },
  },
  {
    key: "meta-ads",
    name: "Meta Ads Projekt",
    domain: "META_ADS",
    description: "Zugriff, Zielgruppen, Creatives mit Freigabe und Kampagnenstart.",
    definition: {
      briefing: [
        COMPANY_QUESTIONS,
        {
          key: "meta",
          title: "Meta Ads",
          questions: [
            { key: "meta_goal", label: "Was soll die Kampagne erreichen?", type: "select", options: ["Anfragen", "Verkäufe im Shop", "Besuche vor Ort", "Reichweite"], required: true },
            { key: "meta_offer", label: "Welches Angebot steht im Mittelpunkt?", type: "textarea", required: true },
            { key: "meta_no_go", label: "Was dürfen Anzeigen auf keinen Fall zeigen oder sagen?", type: "textarea", required: false },
            { key: "meta_assets", label: "Welches Bild- und Videomaterial gibt es bereits?", type: "multiselect", options: ["Produktfotos", "Fotos aus dem Betrieb", "Videos", "Kundenstimmen", "Noch nichts"], required: true },
          ],
        },
      ],
      materials: [{ key: "raw_material", title: "Fotos oder Videos für die Anzeigen", description: "Rohmaterial genügt – Zuschnitt und Texte übernehmen wir.", required: true, milestoneKey: "creatives", neededOffsetDays: 6 }],
      access: [{ kind: "META_BUSINESS", label: "Meta Business-Konto (Partnerzugriff per Einladung)", required: true }],
      milestones: [
        { key: "access", title: "Zugänge vollständig", offsetDays: 5, customerVisible: true },
        { key: "creatives", title: "Creatives freigegeben", offsetDays: 14, customerVisible: true },
        { key: "go", title: "Kampagnenstart", offsetDays: 18, customerVisible: true },
      ],
      tasks: [
        { key: "request_access", title: "Partnerzugriff anfragen und prüfen", role: "LEAD", offsetDays: 2, estimateMinutes: 30, milestoneKey: "access" },
        { key: "concept", title: "Zielgruppen und Motive planen", role: "LEAD", offsetDays: 6, estimateMinutes: 180, needsBriefing: true },
        { key: "produce", title: "Creatives produzieren", role: "UNASSIGNED", offsetDays: 11, estimateMinutes: 360, milestoneKey: "creatives", dependsOn: ["concept"], blockedByMaterial: ["raw_material"] },
        { key: "creative_approval", title: "Creatives zur Freigabe vorlegen", role: "LEAD", offsetDays: 12, estimateMinutes: 30, milestoneKey: "creatives", dependsOn: ["produce"], customerVisible: true },
        { key: "pixel_check", title: "Pixel und Ereignisse prüfen", role: "LEAD", offsetDays: 14, estimateMinutes: 90, blockedByAccess: ["META_BUSINESS"] },
        { key: "launch", title: "Freigegebene Kampagne im Werbekonto anlegen", description: "Die Einrichtung geschieht im Werbekonto selbst. Das Panel veröffentlicht keine Anzeigen.", role: "LEAD", offsetDays: 18, estimateMinutes: 120, milestoneKey: "go", dependsOn: ["creative_approval", "pixel_check"], blockedByAccess: ["META_BUSINESS"] },
      ],
      checklists: [],
      recurringTasks: [
        { key: "creative_check", title: "Creatives auf Ermüdung prüfen", dayOfPeriod: 8, estimateMinutes: 45 },
        { key: "audience_check", title: "Zielgruppen und Budgetverteilung prüfen", dayOfPeriod: 15, estimateMinutes: 45 },
        { key: "report", title: "Monatsbericht vorbereiten", dayOfPeriod: 25, estimateMinutes: 60 },
      ],
      pageFields: [],
      approval: { reminderDays: 2, note: "Bitte entscheiden Sie jedes Motiv einzeln. Freigegebene Motive gehen in die Kampagne, zurückgegebene überarbeiten wir." },
      portalIntro: "Hier sehen Sie, was für Ihre Kampagne ansteht und welche Motive auf Ihre Entscheidung warten.",
    },
  },
  {
    key: "website-care",
    name: "Website-Wartung",
    domain: "CARE",
    description: "Monatliche Pflege: Updates, Sicherungen, Erreichbarkeit.",
    definition: {
      briefing: [],
      materials: [],
      access: [{ kind: "HOSTING", label: "Hosting-Zugang", required: true }, { kind: "CMS", label: "Redaktionssystem (Administrator)", required: true }],
      milestones: [],
      tasks: [],
      checklists: [],
      recurringTasks: [
        { key: "updates", title: "Updates einspielen und prüfen", dayOfPeriod: 3, estimateMinutes: 30, checklist: ["Sicherung vor dem Update", "System und Erweiterungen aktualisiert", "Formulare getestet"] },
        { key: "backup", title: "Sicherung und Wiederherstellung stichprobenartig prüfen", dayOfPeriod: 10, estimateMinutes: 15 },
        { key: "uptime", title: "Erreichbarkeit und Zertifikat prüfen", dayOfPeriod: 20, estimateMinutes: 15 },
      ],
      pageFields: [],
      approval: { reminderDays: 2, note: "" },
      portalIntro: "",
    },
  },
];

const WEBSITE_PLAN: PaymentPlanStep[] = [
  { label: "Anzahlung 30 %", percentBp: 3000, trigger: "ORDER_START" },
  { label: "Schlussrechnung", percentBp: 7000, trigger: "COMPLETION" },
];

interface ServiceSeed {
  key: string;
  name: string;
  domain: ServiceDomain;
  description: string;
  exclusions?: string;
  unit: string;
  pricingModel: "FIXED" | "HOURLY" | "DAILY" | "MONTHLY" | "TIERED";
  billing: "ONE_TIME" | "MONTHLY";
  costKind?: "FEE" | "THIRD_PARTY" | "MEDIA_BUDGET";
  mediaPayer?: "CLIENT_DIRECT" | "VIA_AGENCY";
  taxRateBp?: number;
  priceCents: number;
  tiers?: { minQuantityMilli: number; unitPriceCents: number }[];
  minQuantityMilli?: number;
  plannedMinutes?: number;
  internalCostRateCents?: number;
  expectedExternalCostCents?: number;
  includedRevisions?: number;
  deliverables?: DeliverableDef[];
  variantGroup?: string;
  variantLabel?: string;
  optionalByDefault?: boolean;
  defaultTermMonths?: number;
  defaultPaymentPlan?: PaymentPlanStep[];
  contractTerms?: Record<string, unknown>;
  template?: string;
}

export const SERVICES: ServiceSeed[] = [
  {
    key: "website",
    name: "Website mit sechs Unterseiten",
    domain: "WEBSITE",
    description: "Konzeption, individuelles Design und Umsetzung einer Website mit sechs Unterseiten, optimiert für Smartphone, Tablet und Desktop. Zwei Korrekturschleifen sind enthalten.",
    exclusions: "Texterstellung über Stichpunkte hinaus, Fotoproduktion, Mehrsprachigkeit, Shop-Funktionen.",
    unit: "Pauschal",
    pricingModel: "FIXED",
    billing: "ONE_TIME",
    priceCents: 480000,
    plannedMinutes: 52 * 60,
    internalCostRateCents: 5500,
    expectedExternalCostCents: 18000,
    includedRevisions: 2,
    deliverables: [{ key: "page", title: "Unterseite", kind: "PAGE", count: 6, unitTitles: ["Startseite", "Leistungen", "Über uns", "Referenzen", "Kontakt", "Impressum und Datenschutz"] }],
    defaultPaymentPlan: WEBSITE_PLAN,
    template: "website",
  },
  {
    key: "website-extra-page",
    name: "Zusätzliche Unterseite",
    domain: "WEBSITE",
    description: "Gestaltung und Umsetzung einer weiteren Unterseite im freigegebenen Design.",
    unit: "Seite",
    pricingModel: "FIXED",
    billing: "ONE_TIME",
    priceCents: 48000,
    minQuantityMilli: 1000,
    plannedMinutes: 300,
    internalCostRateCents: 5500,
    deliverables: [{ key: "extra-page", title: "Zusätzliche Unterseite", kind: "PAGE", perUnit: true }],
    optionalByDefault: true,
  },
  {
    key: "care-basic",
    name: "Website-Wartung Basis",
    domain: "CARE",
    description: "Monatliche Updates, Sicherungen und Prüfung der Erreichbarkeit. 30 Minuten für kleine Änderungen sind enthalten.",
    unit: "Monat",
    pricingModel: "MONTHLY",
    billing: "MONTHLY",
    priceCents: 8900,
    plannedMinutes: 60,
    internalCostRateCents: 5500,
    variantGroup: "Wartung",
    variantLabel: "Basis",
    optionalByDefault: true,
    defaultTermMonths: 12,
    contractTerms: { includedMinutes: 30, rolloverPolicy: "EXPIRE", overagePolicy: "APPROVAL", overageRateCents: 9500, noticeDays: 30, minTermMonths: 12, renewalMonths: 12, portalDisplay: "HOURS", billInAdvance: true, includedServices: "Updates, Sicherungen, Erreichbarkeitsprüfung, 30 Minuten für kleine Änderungen." },
    template: "website-care",
  },
  {
    key: "care-plus",
    name: "Website-Wartung Plus",
    domain: "CARE",
    description: "Wie Basis, zusätzlich zwei Stunden für inhaltliche Änderungen je Monat und Reaktion am selben Werktag.",
    unit: "Monat",
    pricingModel: "MONTHLY",
    billing: "MONTHLY",
    priceCents: 18900,
    plannedMinutes: 150,
    internalCostRateCents: 5500,
    variantGroup: "Wartung",
    variantLabel: "Plus",
    optionalByDefault: true,
    defaultTermMonths: 12,
    contractTerms: { includedMinutes: 120, rolloverPolicy: "CARRY_OVER", rolloverMaxMinutes: 120, overagePolicy: "APPROVAL", overageRateCents: 9500, noticeDays: 30, minTermMonths: 12, renewalMonths: 12, portalDisplay: "HOURS", billInAdvance: true, includedServices: "Updates, Sicherungen, Erreichbarkeitsprüfung, zwei Stunden für Änderungen, Reaktion am selben Werktag." },
    template: "website-care",
  },
  {
    key: "google-ads-care",
    name: "Google Ads Betreuung",
    domain: "GOOGLE_ADS",
    description: "Laufende Betreuung des Google-Ads-Kontos: Suchbegriffe, Gebote, Anzeigentests und ein Monatsbericht. Fünf Stunden je Monat sind enthalten.",
    exclusions: "Das Werbebudget zahlen Sie direkt an Google. Es ist nicht Teil unserer Rechnung.",
    unit: "Monat",
    pricingModel: "MONTHLY",
    billing: "MONTHLY",
    priceCents: 65000,
    plannedMinutes: 300,
    internalCostRateCents: 5500,
    includedRevisions: 1,
    defaultTermMonths: 3,
    contractTerms: { includedMinutes: 300, rolloverPolicy: "EXPIRE", overagePolicy: "APPROVAL", overageRateCents: 9500, noticeDays: 30, minTermMonths: 3, renewalMonths: 1, portalDisplay: "HOURS", billInAdvance: false, includedServices: "Kontopflege, Suchbegriffe, Gebote, Anzeigentests, Monatsbericht. Fünf Stunden je Monat." },
    template: "google-ads",
  },
  {
    key: "google-ads-budget",
    name: "Werbebudget Google Ads",
    domain: "GOOGLE_ADS",
    description: "Monatliches Werbebudget. Sie zahlen es direkt an Google.",
    unit: "Monat",
    pricingModel: "MONTHLY",
    billing: "MONTHLY",
    costKind: "MEDIA_BUDGET",
    mediaPayer: "CLIENT_DIRECT",
    taxRateBp: 0,
    priceCents: 200000,
  },
  {
    key: "meta-ads-start",
    name: "Meta Ads Kampagnenstart",
    domain: "META_ADS",
    description: "Zielgruppen, Kampagnenstruktur, Pixel-Prüfung und Start einer Kampagne auf Facebook und Instagram.",
    unit: "Pauschal",
    pricingModel: "FIXED",
    billing: "ONE_TIME",
    priceCents: 120000,
    plannedMinutes: 14 * 60,
    internalCostRateCents: 5500,
    includedRevisions: 1,
    defaultPaymentPlan: [{ label: "Rechnung bei Kampagnenstart", percentBp: 10000, trigger: "MILESTONE", milestoneKey: "go" }],
    template: "meta-ads",
  },
  {
    key: "meta-creatives",
    name: "Anzeigenmotive",
    domain: "META_ADS",
    description: "Gestaltung von Anzeigenmotiven aus Ihrem Bildmaterial, jeweils für Feed und Story. Eine Korrekturschleife je Motiv ist enthalten.",
    unit: "Motiv",
    pricingModel: "TIERED",
    billing: "ONE_TIME",
    priceCents: 22000,
    tiers: [
      { minQuantityMilli: 4000, unitPriceCents: 19500 },
      { minQuantityMilli: 8000, unitPriceCents: 17000 },
    ],
    minQuantityMilli: 1000,
    plannedMinutes: 90,
    internalCostRateCents: 5500,
    includedRevisions: 1,
    deliverables: [{ key: "creative", title: "Anzeigenmotiv", kind: "CREATIVE", perUnit: true }],
  },
  {
    key: "meta-ads-budget",
    name: "Werbebudget Meta Ads",
    domain: "META_ADS",
    description: "Monatliches Werbebudget. Sie zahlen es direkt an Meta.",
    unit: "Monat",
    pricingModel: "MONTHLY",
    billing: "MONTHLY",
    costKind: "MEDIA_BUDGET",
    mediaPayer: "CLIENT_DIRECT",
    taxRateBp: 0,
    priceCents: 150000,
  },
  {
    key: "consulting",
    name: "Beratung",
    domain: "CONSULTING",
    description: "Beratung nach Aufwand, abgerechnet je angefangene Viertelstunde.",
    unit: "Std.",
    pricingModel: "HOURLY",
    billing: "ONE_TIME",
    priceCents: 12000,
    plannedMinutes: 60,
    internalCostRateCents: 5500,
  },
  {
    key: "workshop",
    name: "Strategie-Workshop",
    domain: "CONSULTING",
    description: "Ganztägiger Workshop vor Ort mit Vor- und Nachbereitung.",
    unit: "Tag",
    pricingModel: "DAILY",
    billing: "ONE_TIME",
    priceCents: 140000,
    plannedMinutes: 12 * 60,
    internalCostRateCents: 6500,
    expectedExternalCostCents: 12000,
  },
  {
    key: "stock-licences",
    name: "Bildlizenzen",
    domain: "OTHER",
    description: "Lizenzen für Bildmaterial, weiterberechnet ohne Aufschlag.",
    unit: "Pauschal",
    pricingModel: "FIXED",
    billing: "ONE_TIME",
    costKind: "THIRD_PARTY",
    priceCents: 15000,
    expectedExternalCostCents: 15000,
    optionalByDefault: true,
  },
];

export const EMAIL_TEMPLATES: { key: string; name: string; description: string; subject: string; body: string }[] = [
  { key: "quote.sent", name: "Angebot versendet", description: "Geht an den Ansprechpartner, sobald ein Angebot versendet wird.", subject: "Ihr Angebot {nummer} von {agentur}", body: "{anrede}\n\nIhr Angebot „{titel}“ liegt für Sie bereit. Sie können es im Kundenportal prüfen, Optionen wählen und verbindlich annehmen:\n{link}\n\nDas Angebot ist bis zum {gueltig_bis} gültig.{nachricht}" },
  { key: "quote.answer", name: "Antwort auf Rückfrage zum Angebot", description: "Geht an den Kontakt, der eine Rückfrage zu einer Angebotsposition gestellt hat.", subject: "Antwort auf Ihre Rückfrage zum Angebot {nummer}", body: "Guten Tag,\n\nzu Ihrer Rückfrage{position} haben wir geantwortet:\n\n{antwort}\n\nZum Angebot: {link}" },
  { key: "briefing.sent", name: "Briefing gesendet", description: "Bittet die Kontakte, die Material liefern dürfen, das Briefing auszufüllen.", subject: "Ihr Briefing für „{auftrag}“", body: "{anrede}\n\ndamit wir starten können, brauchen wir einige Angaben von Ihnen ({anzahl} Fragen). Sie können jederzeit unterbrechen – Ihre Antworten werden gespeichert.\n\n{link}" },
  { key: "query.asked", name: "Rückfrage gestellt", description: "Geht an den Kontakt, an den eine Rückfrage gerichtet ist.", subject: "Rückfrage zu „{auftrag}“: {betreff}", body: "{anrede}\n\nwir haben eine Rückfrage{kontext}:\n\n{frage}\n\n{frist}Antworten können Sie direkt hier:\n{link}" },
  { key: "material.reminder", name: "Erinnerung an offenes Material", description: "Fasst alle offenen Punkte eines Auftrags in einer Nachricht zusammen.", subject: "Noch offen für „{auftrag}“: {anzahl}", body: "{anrede}\n\nfür „{auftrag}“ fehlt uns noch:\n\n{liste}\n\nHochladen können Sie alles an einer Stelle:\n{link}" },
  { key: "material.replacement", name: "Ersatz für ungeeignetes Material", description: "Geht hinaus, wenn geliefertes Material nicht verwendet werden kann.", subject: "Bitte neu liefern: {material}", body: "{anrede}\n\ndas gelieferte Material „{material}“ können wir so leider nicht verwenden:\n\n{hinweis}\n\nBitte laden Sie eine neue Fassung hoch:\n{link}" },
  { key: "approval.requested", name: "Bitte um Freigabe", description: "Geht an die Kontakte, die Ergebnisse freigeben dürfen.", subject: "Bitte um Freigabe: {titel}", body: "Guten Tag,\n\nfür „{auftrag}“ {anzahl} zur Freigabe bereit: {titel}.{frist}\n\n{nachricht}Ansehen, kommentieren und entscheiden können Sie hier:\n{link}" },
  { key: "approval.reminder", name: "Erinnerung an offene Freigabe", description: "Erinnert die freigabeberechtigten Kontakte an eine offene Freigabe – höchstens einmal am Tag.", subject: "Erinnerung: Bitte um Freigabe – {titel}", body: "Guten Tag,\n\nfür „{auftrag}“ {anzahl} noch auf Ihre Entscheidung: {titel}.{frist}\n\nAnsehen, kommentieren und entscheiden können Sie hier:\n{link}" },
  { key: "change.offered", name: "Nachtrag angeboten", description: "Geht an die Kontakte, die Budget freigeben dürfen.", subject: "Nachtrag {nummer} zu „{auftrag}“", body: "Guten Tag,\n\nzu Ihrem Wunsch „{titel}“ haben wir einen Nachtrag vorbereitet: {betrag} netto.{termin}\n\nSie sehen dort, was bisher vereinbart ist, was hinzukommt und was es kostet. Erst mit Ihrer Bestätigung wird der Nachtrag Teil des Auftrags.\n\n{link}" },
  { key: "invoice.published", name: "Rechnung bereitgestellt", description: "Geht an die Kontakte, die Rechnungen erhalten.", subject: "{titel} {nummer} von {agentur}", body: "Guten Tag,\n\n{titel} {nummer} über {betrag} steht im Kundenportal für Sie bereit:\n{link}\n\n{faelligkeit}" },
  { key: "contingent.low", name: "Kontingent fast aufgebraucht", description: "Bittet um Abstimmung, wenn das Monatskontingent zur Neige geht.", subject: "Ihr Kontingent für {monat} ist fast aufgebraucht", body: "Guten Tag,\n\ndas vereinbarte Kontingent für „{vertrag}“ ist im {monat} zu {prozent} % verbraucht. Damit nichts liegen bleibt, können Sie im Kundenportal zusätzliches Budget freigeben oder Aufgaben in den nächsten Monat legen:\n{link}" },
  { key: "invitation.portal", name: "Einladung ins Kundenportal", description: "Geht an einen Kundenkontakt, der einen Zugang zum Kundenportal erhält.", subject: "Ihr Zugang zum Kundenportal von {agentur}", body: "{anrede}\n\n{eingeladen_von} von {agentur} hat für Sie einen Zugang zum Kundenportal vorbereitet. Dort finden Sie Ihre Aufträge, offene Punkte, Freigaben und Unterlagen an einer Stelle.\n\nBitte legen Sie über diesen Link Ihr Passwort fest:\n{link}\n\nDer Link gilt bis {gueltig_bis} und lässt sich nur einmal verwenden. Sie melden sich danach mit Ihrer E-Mail-Adresse {email} an.\n\nFalls Sie diese Einladung nicht erwarten, brauchen Sie nichts zu tun – ohne Ihr Zutun entsteht kein Zugang." },
  { key: "invitation.staff", name: "Einladung in die Agentursoftware", description: "Geht an neue Mitarbeitende und freie Mitarbeitende.", subject: "Einladung zu {agentur}", body: "Guten Tag {name},\n\n{eingeladen_von} hat Sie zur Agentursoftware von {agentur} eingeladen ({rolle}).\n\nBitte legen Sie über diesen Link Ihr Passwort fest:\n{link}\n\nDer Link gilt bis {gueltig_bis} und lässt sich nur einmal verwenden. Sie melden sich danach mit Ihrer E-Mail-Adresse {email} an." },
  { key: "order.feedback", name: "Bitte um Rückmeldung nach Abschluss", description: "Geht nach dem Projektabschluss an die Ansprechpartner.", subject: "„{auftrag}“ ist abgeschlossen – wie war die Zusammenarbeit?", body: "Guten Tag,\n\n„{auftrag}“ ist abgeschlossen. Alle Dateien und Zugangshinweise finden Sie weiterhin im Kundenportal:\n{link}\n\nWas lief gut, was sollten wir beim nächsten Mal anders machen? Eine kurze Antwort auf diese Nachricht genügt." },
];

const HOLIDAYS: [string, string][] = [
  ["2026-01-01", "Neujahr"], ["2026-04-03", "Karfreitag"], ["2026-04-06", "Ostermontag"], ["2026-05-01", "Tag der Arbeit"], ["2026-05-14", "Christi Himmelfahrt"],
  ["2026-05-25", "Pfingstmontag"], ["2026-06-04", "Fronleichnam"], ["2026-10-03", "Tag der Deutschen Einheit"], ["2026-11-01", "Allerheiligen"], ["2026-12-25", "1. Weihnachtstag"], ["2026-12-26", "2. Weihnachtstag"],
  ["2027-01-01", "Neujahr"], ["2027-03-26", "Karfreitag"], ["2027-03-29", "Ostermontag"], ["2027-05-01", "Tag der Arbeit"], ["2027-05-06", "Christi Himmelfahrt"],
  ["2027-05-17", "Pfingstmontag"], ["2027-05-27", "Fronleichnam"], ["2027-10-03", "Tag der Deutschen Einheit"], ["2027-11-01", "Allerheiligen"], ["2027-12-25", "1. Weihnachtstag"], ["2027-12-26", "2. Weihnachtstag"],
];

export interface BaseData {
  users: Record<"owner" | "lead" | "staff" | "accounting" | "freelancer", { id: string; name: string; email: string }>;
  services: Record<string, { id: string; name: string }>;
  templates: Record<string, { id: string; versionId: string }>;
  stages: Record<"new" | "qualified" | "quoted" | "negotiation" | "won" | "lost", string>;
}

export const DEMO_USERS: { slot: keyof BaseData["users"]; name: string; email: string; role: Role; title: string; costRateCents: number; weeklyMinutes: number }[] = [
  { slot: "owner", name: "Katharina Brandt", email: "inhaberin@shield-digital.example", role: "OWNER", title: "Inhaberin", costRateCents: 6500, weeklyMinutes: 2400 },
  { slot: "lead", name: "Jonas Meier", email: "projektleitung@shield-digital.example", role: "PROJECT_LEAD", title: "Projektleitung", costRateCents: 5500, weeklyMinutes: 2400 },
  { slot: "staff", name: "Lea Sommer", email: "mitarbeit@shield-digital.example", role: "STAFF", title: "Design und Umsetzung", costRateCents: 4800, weeklyMinutes: 1920 },
  { slot: "accounting", name: "Petra Winkler", email: "buchhaltung@shield-digital.example", role: "ACCOUNTING", title: "Buchhaltung", costRateCents: 4500, weeklyMinutes: 1200 },
  { slot: "freelancer", name: "Timo Aksoy", email: "freelancer@shield-digital.example", role: "FREELANCER", title: "Freier Entwickler", costRateCents: 7000, weeklyMinutes: 960 },
];

/** Legt die Stammdaten an. priceFrom ist das Gültigkeitsdatum der ersten Preisliste. */
export async function seedBase(options: { priceFrom?: Date } = {}): Promise<BaseData> {
  const priceFrom = options.priceFrom ?? day(2026, 1, 1);

  await db.agencySettings.create({
    data: {
      id: "agency",
      name: "Shield Digital",
      legalName: "Shield Digital GmbH",
      street: "Lindenstraße 14",
      zip: "50674",
      city: "Köln",
      email: "hallo@shield-digital.example",
      phone: "+49 221 555 01 40",
      website: "https://shield-digital.example",
      bankName: "Rheinische Musterbank",
      iban: "DE02 1203 0000 0000 2020 51",
      bic: "BYLADEM1001",
      accountHolder: "Shield Digital GmbH",
      vatId: "DE123456789",
      taxNumber: "214/5901/0000",
      registerCourt: "Amtsgericht Köln",
      registerNumber: "HRB 00000",
      managingDirectors: "Katharina Brandt",
      emailFromName: "Shield Digital",
      emailFromAddress: "hallo@shield-digital.example",
      emailSignature: "Shield Digital GmbH · Lindenstraße 14 · 50674 Köln",
    },
  });
  await db.holiday.createMany({ data: HOLIDAYS.map(([date, name]) => ({ date: new Date(`${date}T00:00:00.000Z`), name })) });

  const users = {} as BaseData["users"];
  for (const u of DEMO_USERS) {
    const created = await createUserWithPassword({ name: u.name, email: u.email, password: DEMO_PASSWORD, role: u.role, title: u.title, costRateCents: u.costRateCents, weeklyMinutes: u.weeklyMinutes });
    users[u.slot] = { id: created.id, name: u.name, email: u.email };
  }

  const stageRows: [keyof BaseData["stages"], string, "OPEN" | "WON" | "LOST", number][] = [
    ["new", "Neu", "OPEN", 10],
    ["qualified", "Qualifiziert", "OPEN", 30],
    ["quoted", "Angebot gesendet", "OPEN", 50],
    ["negotiation", "In Abstimmung", "OPEN", 70],
    ["won", "Gewonnen", "WON", 100],
    ["lost", "Verloren", "LOST", 0],
  ];
  const stages = {} as BaseData["stages"];
  for (const [index, [slot, name, kind, probabilityPct]] of stageRows.entries()) {
    const stage = await db.pipelineStage.create({ data: { name, kind, probabilityPct, sortOrder: index } });
    stages[slot] = stage.id;
  }
  await db.lostReason.createMany({ data: ["Preis", "Anderer Anbieter", "Kein Bedarf mehr", "Keine Rückmeldung", "Zeitpunkt passt nicht"].map((label) => ({ label })) });
  await db.callGuide.create({
    data: {
      name: "Erstgespräch",
      description: "Leitfaden für das erste Telefonat mit einem Interessenten.",
      questions: [
        { key: "anlass", label: "Was ist der Anlass der Anfrage?", type: "textarea" },
        { key: "summary", label: "Was macht das Unternehmen?", type: "textarea", factKey: "company.summary" },
        { key: "zielgruppe", label: "Wer soll erreicht werden?", type: "textarea", factKey: "company.target_group" },
        { key: "bisher", label: "Was wurde bisher versucht – mit welchem Ergebnis?", type: "textarea" },
        { key: "entscheider", label: "Wer entscheidet über den Auftrag?", type: "text" },
        { key: "budget", label: "Welcher Rahmen ist vorgesehen?", type: "select", options: ["unter 3.000 €", "3.000 bis 8.000 €", "8.000 bis 15.000 €", "über 15.000 €", "noch offen"] },
        { key: "start", label: "Bis wann soll es losgehen?", type: "text" },
      ] as Prisma.InputJsonValue,
    },
  });

  const templates: BaseData["templates"] = {};
  for (const t of TEMPLATES) {
    const template = await db.workflowTemplate.create({
      data: {
        key: t.key,
        name: t.name,
        domain: t.domain,
        description: t.description,
        versions: { create: { versionNo: 1, status: "PUBLISHED", definition: t.definition as unknown as Prisma.InputJsonValue, changeNote: "Erste Fassung", publishedAt: new Date(), publishedById: users.owner.id, createdById: users.owner.id } },
      },
      include: { versions: true },
    });
    templates[t.key] = { id: template.id, versionId: template.versions[0].id };
  }

  const services: BaseData["services"] = {};
  for (const [index, s] of SERVICES.entries()) {
    const service = await db.service.create({
      data: {
        key: s.key,
        name: s.name,
        domain: s.domain,
        description: s.description,
        exclusions: s.exclusions ?? "",
        unit: s.unit,
        pricingModel: s.pricingModel,
        billing: s.billing,
        costKind: s.costKind ?? "FEE",
        mediaPayer: s.mediaPayer ?? null,
        taxRateBp: s.taxRateBp ?? 1900,
        minQuantityMilli: s.minQuantityMilli ?? null,
        plannedMinutes: s.plannedMinutes ?? null,
        internalCostRateCents: s.internalCostRateCents ?? null,
        expectedExternalCostCents: s.expectedExternalCostCents ?? null,
        includedRevisions: s.includedRevisions ?? 0,
        deliverables: (s.deliverables ?? []) as unknown as Prisma.InputJsonValue,
        variantGroup: s.variantGroup ?? null,
        variantLabel: s.variantLabel ?? null,
        optionalByDefault: s.optionalByDefault ?? false,
        defaultTermMonths: s.defaultTermMonths ?? null,
        defaultPaymentPlan: s.defaultPaymentPlan ? (s.defaultPaymentPlan as unknown as Prisma.InputJsonValue) : undefined,
        contractTerms: s.contractTerms ? (s.contractTerms as Prisma.InputJsonValue) : undefined,
        templateId: s.template ? templates[s.template].id : null,
        sortOrder: index,
        priceVersions: { create: { validFrom: priceFrom, unitPriceCents: s.priceCents, tiers: s.tiers ? (s.tiers as unknown as Prisma.InputJsonValue) : undefined, note: "Preisliste 2026", createdById: users.owner.id } },
      },
    });
    services[s.key] = { id: service.id, name: service.name };
  }

  await db.package.create({
    data: {
      name: "Website und Google Ads",
      description: "Neue Website, laufende Google-Ads-Betreuung und das Werbebudget – mit Wartung als Option.",
      items: {
        create: [
          { serviceId: services["website"].id, sortOrder: 0 },
          { serviceId: services["website-extra-page"].id, sortOrder: 1, isOptional: true },
          { serviceId: services["google-ads-care"].id, sortOrder: 2 },
          { serviceId: services["google-ads-budget"].id, sortOrder: 3 },
          { serviceId: services["care-basic"].id, sortOrder: 4, isOptional: true, optionGroup: "Wartung" },
          { serviceId: services["care-plus"].id, sortOrder: 5, isOptional: true, optionGroup: "Wartung" },
        ],
      },
    },
  });
  await db.package.create({
    data: {
      name: "Meta Ads Start",
      description: "Kampagnenstart mit vier Anzeigenmotiven und Werbebudget.",
      items: {
        create: [
          { serviceId: services["meta-ads-start"].id, sortOrder: 0 },
          { serviceId: services["meta-creatives"].id, sortOrder: 1, quantityMilli: 4000 },
          { serviceId: services["meta-ads-budget"].id, sortOrder: 2 },
        ],
      },
    },
  });

  await db.emailTemplate.createMany({ data: EMAIL_TEMPLATES });
  await ensureDefaultRules();

  // Anbindungen: ehrlich als „nicht eingerichtet“ – echte Zugangsdaten gibt es in der Demo nicht.
  await db.integration.createMany({
    data: [
      { key: "SMTP", label: "E-Mail-Versand (SMTP)" },
      { key: "inbound_email", label: "Eingehende E-Mails" },
      { key: "google_ads", label: "Google Ads (nur lesend)" },
      { key: "meta_ads", label: "Meta Ads (nur lesend)" },
      { key: "ga4", label: "Google Analytics 4" },
      { key: "search_console", label: "Google Search Console" },
      { key: "assistant", label: "Assistent (KI)" },
      // Der Zeitgeber ist in der Demo noch nie gelaufen – der erste Lauf trägt hier seinen Stand ein.
      { key: "scheduler", label: "Zeitgeber" },
    ],
  });

  return { users, services, templates, stages };
}
