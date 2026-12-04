"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Spinner } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Menu, menuItemClass } from "@/components/ui/menu";
import { EmptyState } from "@/components/ui/page";
import { toast } from "@/components/ui/toast";
import type { ActionResult } from "@/lib/action-types";
import { formatHoursDecimal, formatMoney, formatMoneyPlain, formatPercent, formatQuantity, lineNet, parseHours, parseMoney, parsePercent, parseQuantity, type Totals } from "@/lib/money";
import { isDirectMedia, itemCosting, quoteTotals, type CalcItem } from "@/lib/quote-calc";
import { itemRowAction, saveItemFieldAction } from "./actions";

// Positionstabelle des Angebotsentwurfs.
//
// Jede Zelle speichert beim Verlassen des Felds; Netto und Summen rechnen schon beim Tippen mit
// derselben Kalkulation wie der Server. Alle Zeilen und der Summenblock teilen ein Spaltenraster,
// damit Beträge an einer Kante stehen.

export interface EditorItem extends CalcItem {
  description: string;
  unit: string;
  listPriceCents: number | null;
  priceSource: string;
  termMonths: number | null;
  includedRevisions: number;
  /** Position stammt aus dem Leistungskatalog (hat einen Listenpreis). */
  fromCatalog: boolean;
}

type FieldName = Parameters<typeof saveItemFieldAction>[0]["field"];
type Raw = string | number | boolean | null;
type RowOp = "up" | "down" | "duplicate" | "remove" | "resetPrice";

/**
 * Spalten ab 1024 px: Pos · Leistung · Menge · Einheit · Einzelpreis · Rabatt · USt · Netto · Menü.
 * Zeilen und Summenblock verwenden dieselbe Vorlage. Darunter stehen die Angaben einer Position
 * gestapelt und beschriftet.
 */
const COLS = "grid-cols-[1.5rem_repeat(3,minmax(0,1fr))_1.75rem] gap-x-2 lg:grid-cols-[1.5rem_minmax(0,1fr)_4rem_5.25rem_7rem_4.75rem_3.75rem_7.75rem_1.75rem]";
const SUM_COLS = "grid-cols-[minmax(0,1fr)_auto] gap-x-2 lg:grid-cols-[1.5rem_minmax(0,1fr)_4rem_5.25rem_7rem_4.75rem_3.75rem_7.75rem_1.75rem]";
/** Einzug, mit dem ruhender Text bündig zum Text in einem Zellenfeld steht. */
const INSET = "px-[calc(0.375rem+1px)]";
const CELL = "input input-cell max-lg:border-line-input max-lg:bg-white";

const OFFLINE = "Keine Verbindung zum Server. Ihre Eingabe bleibt im Feld stehen – bitte versuchen Sie es erneut.";

// ── Eingabe einzelner Zellen ────────────────────────────────────────────────

/** Ergebnis einer Eingabe: Festkommawert, null (leer) oder undefined (ungültig). */
type Parsed = number | null | undefined;

interface Spec {
  field: FieldName;
  parse: (text: string) => Parsed;
  format: (value: number | null) => string;
  hint: string;
}

const plain = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 });

function percentIn(text: string): Parsed {
  if (text.trim() === "") return 0;
  const bp = parsePercent(text);
  return bp !== null && bp >= 0 && bp <= 10000 ? bp : undefined;
}

function optionalMoney(text: string): Parsed {
  if (text.trim() === "") return null;
  const cents = parseMoney(text);
  return cents !== null && cents >= 0 && cents <= 1_000_000_000 ? cents : undefined;
}

function wholeNumber(text: string, min: number, max: number, empty: number | null): Parsed {
  const s = text.trim();
  if (s === "") return empty;
  if (!/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return n >= min && n <= max ? n : undefined;
}

const SPECS = {
  quantityMilli: {
    field: "quantity",
    parse: (t) => {
      const v = parseQuantity(t);
      return v !== null && v > 0 && v <= 100_000_000 ? v : undefined;
    },
    format: (v) => formatQuantity(v),
    hint: "Bitte eine Menge größer als 0 angeben.",
  },
  unitPriceCents: {
    field: "unitPrice",
    parse: (t) => {
      const v = parseMoney(t);
      return v !== null && v >= 0 && v <= 1_000_000_000 ? v : undefined;
    },
    format: (v) => formatMoneyPlain(v),
    hint: "Bitte einen Betrag angeben, zum Beispiel 1.250,00.",
  },
  discountBp: { field: "discount", parse: percentIn, format: (v) => (v ? plain.format(v / 100) : ""), hint: "Bitte einen Rabatt zwischen 0 und 100 angeben." },
  taxRateBp: { field: "taxRate", parse: percentIn, format: (v) => plain.format((v ?? 0) / 100), hint: "Bitte den Steuersatz in Prozent angeben, zum Beispiel 19." },
  termMonths: { field: "termMonths", parse: (t) => wholeNumber(t, 1, 120, null), format: (v) => (v === null ? "" : String(v)), hint: "Bitte eine Laufzeit zwischen 1 und 120 Monaten angeben oder das Feld leer lassen." },
  includedRevisions: { field: "includedRevisions", parse: (t) => wholeNumber(t, 0, 50, 0), format: (v) => String(v ?? 0), hint: "Bitte eine Zahl zwischen 0 und 50 angeben." },
  plannedMinutes: {
    field: "plannedHours",
    parse: (t) => {
      if (t.trim() === "") return null;
      const minutes = parseHours(t);
      return minutes !== null && minutes >= 0 && minutes <= 6_000_000 ? minutes : undefined;
    },
    format: (v) => formatHoursDecimal(v),
    hint: "Bitte Stunden angeben, zum Beispiel 1,5 oder 1:30.",
  },
  internalCostRateCents: { field: "costRate", parse: optionalMoney, format: (v) => formatMoneyPlain(v), hint: "Bitte einen Betrag je Stunde angeben, zum Beispiel 65,00." },
  expectedExternalCostCents: { field: "externalCost", parse: optionalMoney, format: (v) => formatMoneyPlain(v), hint: "Bitte einen Betrag angeben, zum Beispiel 150,00." },
} as const satisfies Record<string, Spec>;

type NumericProp = keyof typeof SPECS;

interface NumberCellProps {
  server: number | null;
  spec: Spec;
  label: string;
  invalid?: boolean;
  variant?: "cell" | "field";
  placeholder?: string;
  describedBy?: string;
  onLive?: (value: Parsed) => void;
  onCommit: (text: string) => void;
  onInvalid: (message: string) => void;
  onClean: () => void;
}

/** Zahlenfeld: zeigt den gespeicherten Wert, prüft beim Verlassen und speichert nur echte Änderungen. */
function NumberCell({ server, spec, label, invalid, variant = "cell", placeholder, describedBy, onLive, onCommit, onInvalid, onClean }: NumberCellProps) {
  const ref = useRef<HTMLInputElement>(null);
  const formatted = spec.format(server);
  // Neuer Stand vom Server: übernehmen, außer der Benutzer tippt gerade in diesem Feld.
  useEffect(() => {
    const el = ref.current;
    if (el && document.activeElement !== el) el.value = formatted;
  }, [formatted]);
  return (
    <input
      ref={ref}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      defaultValue={formatted}
      aria-label={label}
      aria-invalid={invalid || undefined}
      aria-describedby={describedBy}
      placeholder={placeholder}
      className={variant === "cell" ? `${CELL} num text-right` : "input input-sm num"}
      onInput={(event) => onLive?.(spec.parse(event.currentTarget.value))}
      onFocus={(event) => event.currentTarget.select()}
      onBlur={(event) => {
        const el = event.currentTarget;
        if (el.value === formatted) return onClean();
        const parsed = spec.parse(el.value);
        if (parsed === undefined) return onInvalid(spec.hint);
        if (parsed === server) {
          el.value = formatted;
          return onClean();
        }
        onCommit(el.value);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") {
          event.currentTarget.value = formatted;
          onLive?.(server);
          event.currentTarget.blur();
        }
      }}
    />
  );
}

interface TextCellProps {
  server: string;
  label: string;
  invalid?: boolean;
  variant?: "cell" | "field";
  placeholder?: string;
  maxLength: number;
  list?: string;
  describedBy?: string;
  onCommit: (text: string) => void;
  onClean: () => void;
}

/** Einzeiliges Textfeld (Einheit, Name der Variante). */
function TextCell({ server, label, invalid, variant = "cell", placeholder, maxLength, list, describedBy, onCommit, onClean }: TextCellProps) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el && document.activeElement !== el) el.value = server;
  }, [server]);
  return (
    <input
      ref={ref}
      type="text"
      autoComplete="off"
      defaultValue={server}
      aria-label={label}
      aria-invalid={invalid || undefined}
      aria-describedby={describedBy}
      placeholder={placeholder}
      maxLength={maxLength}
      list={list}
      className={variant === "cell" ? CELL : "input input-sm"}
      onBlur={(event) => {
        const el = event.currentTarget;
        if (el.value.trim() === server) {
          el.value = server;
          return onClean();
        }
        onCommit(el.value);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") {
          event.currentTarget.value = server;
          event.currentTarget.blur();
        }
      }}
    />
  );
}

interface GrowingTextProps {
  server: string;
  label: string;
  invalid?: boolean;
  placeholder?: string;
  maxLength: number;
  /** Bezeichnung: ein Absatz, die Eingabetaste speichert. */
  singleParagraph?: boolean;
  className?: string;
  onCommit: (text: string) => void;
  onClean: () => void;
}

/** Mehrzeiliges Zellenfeld, das mit seinem Inhalt wächst – lange Texte umbrechen, statt das Raster zu sprengen. */
function GrowingText({ server, label, invalid, placeholder, maxLength, singleParagraph, className = "", onCommit, onClean }: GrowingTextProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && document.activeElement !== el) el.value = server;
    fit();
  }, [server, fit]);
  // Bei geänderter Breite (Fenster, Drehen des Geräts) neu messen.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fit]);
  return (
    <textarea
      ref={ref}
      rows={1}
      defaultValue={server}
      aria-label={label}
      aria-invalid={invalid || undefined}
      placeholder={placeholder}
      maxLength={maxLength}
      className={`${CELL} block min-h-0 resize-none overflow-hidden px-1.5 py-[0.3125rem] leading-5 [field-sizing:content] [overflow-wrap:anywhere] ${className}`}
      onInput={fit}
      onBlur={(event) => {
        const el = event.currentTarget;
        if (el.value.trim() === server.trim()) {
          el.value = server;
          fit();
          return onClean();
        }
        onCommit(el.value);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && (singleParagraph || event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.currentTarget.blur();
        }
        if (event.key === "Escape") {
          event.currentTarget.value = server;
          fit();
          event.currentTarget.blur();
        }
      }}
    />
  );
}

// ── Editor ──────────────────────────────────────────────────────────────────

interface Override {
  value: number | boolean | string | null;
  /** Serverstand, auf dem die Eingabe beruht – ändert er sich, gilt wieder der Serverstand. */
  base: Raw;
}

interface PositionsEditorProps {
  lockVersion: number;
  items: EditorItem[];
  /** Kleinunternehmer: keine Umsatzsteuer ausweisen. */
  smallBusiness: boolean;
  /** Vorkalkulation je Position zeigen und bearbeiten (Recht „Kalkulation ansehen“). */
  canCost: boolean;
  /** Schaltflächen zum Hinzufügen: zwischen Positionen und Summen, im leeren Angebot als erster Schritt. */
  toolbar: ReactNode;
}

export function PositionsEditor({ lockVersion, items, smallBusiness, canCost, toolbar }: PositionsEditorProps) {
  const [overrides, setOverrides] = useState<Record<string, Override>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(0);
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const versionRef = useRef(lockVersion);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const groupListId = useId();

  // Neuer Stand vom Server: Eingaben, deren Grundlage sich geändert hat, sind gespeichert oder
  // überholt und verfallen. Sonst würde ein alter Wert wieder gelten, sobald die Position später
  // auf denselben Stand zurückkehrt (zum Beispiel nach „Listenpreis wiederherstellen“).
  const [seenItems, setSeenItems] = useState(items);
  if (seenItems !== items) {
    setSeenItems(items);
    const byId = new Map(items.map((item) => [item.id, item as unknown as Record<string, Raw | undefined>]));
    const kept = Object.entries(overrides).filter(([key, override]) => {
      const [itemId, prop] = key.split(":");
      const item = byId.get(itemId);
      return !!item && override.base === (item[prop] ?? null);
    });
    if (kept.length !== Object.keys(overrides).length) setOverrides(Object.fromEntries(kept));
  }

  useEffect(() => {
    versionRef.current = Math.max(versionRef.current, lockVersion);
  }, [lockVersion]);

  // Solange noch gespeichert wird, vor dem Verlassen der Seite warnen.
  useEffect(() => {
    if (pending === 0) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending]);

  /** Speichern und Zeilenaktionen laufen nacheinander, in der Reihenfolge der Eingaben. */
  const enqueue = useCallback((job: () => Promise<void>) => {
    setPending((n) => n + 1);
    queueRef.current = queueRef.current
      .then(job)
      .catch(() => toast.error("Die Änderung konnte nicht verarbeitet werden. Bitte laden Sie die Seite neu."))
      .finally(() => setPending((n) => n - 1));
  }, []);

  const drop = useCallback(<T,>(set: (update: (current: Record<string, T>) => Record<string, T>) => void, key: string) => {
    set((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);

  const save = useCallback(
    (itemId: string, field: FieldName, value: string | boolean, before: Raw, revertKey?: string) => {
      const key = `${itemId}:${field}`;
      drop(setErrors, key);
      enqueue(async () => {
        let result: ActionResult<{ lockVersion: number }>;
        try {
          result = await saveItemFieldAction({ itemId, field, value, before, version: versionRef.current });
        } catch {
          result = { ok: false, error: typeof navigator !== "undefined" && !navigator.onLine ? OFFLINE : "Die Änderung konnte nicht übertragen werden. Ihre Eingabe bleibt im Feld stehen – bitte versuchen Sie es erneut." };
        }
        if (result.ok) {
          if (result.data) versionRef.current = Math.max(versionRef.current, result.data.lockVersion);
          setSaved(true);
          return;
        }
        setErrors((current) => ({ ...current, [key]: result.error }));
        if (result.conflict) setConflict(true);
        // Schalter und Auswahlfelder springen auf den gespeicherten Stand zurück.
        if (revertKey) drop(setOverrides, revertKey);
      });
    },
    [drop, enqueue],
  );

  const rowOp = useCallback(
    (item: EditorItem, op: RowOp) => {
      if (op === "remove" && !window.confirm(`„${item.title}“ aus dem Angebot entfernen?`)) return;
      setBusy((current) => ({ ...current, [item.id]: true }));
      enqueue(async () => {
        let result: ActionResult;
        try {
          result = await itemRowAction({ itemId: item.id, op });
        } catch {
          result = { ok: false, error: typeof navigator !== "undefined" && !navigator.onLine ? OFFLINE : "Die Aktion konnte nicht übertragen werden. Bitte versuchen Sie es erneut." };
        }
        drop(setBusy, item.id);
        if (result.ok) {
          if (result.message) toast.ok(result.message);
          setSaved(true);
        } else {
          toast.error(result.error);
        }
      });
    },
    [drop, enqueue],
  );

  /** Positionen mit den Eingaben, die noch nicht gespeichert sind – Grundlage für Netto und Summen. */
  const effective = useMemo(
    () =>
      items.map((item) => {
        const pick = <K extends keyof EditorItem>(prop: K): EditorItem[K] => {
          const override = overrides[`${item.id}:${String(prop)}`];
          return override && override.base === (item[prop] ?? null) ? (override.value as EditorItem[K]) : item[prop];
        };
        return {
          ...item,
          quantityMilli: pick("quantityMilli"),
          unitPriceCents: pick("unitPriceCents"),
          discountBp: pick("discountBp"),
          taxRateBp: pick("taxRateBp"),
          selected: pick("selected"),
          isOptional: pick("isOptional"),
          mediaPayer: pick("mediaPayer"),
          plannedMinutes: pick("plannedMinutes"),
          internalCostRateCents: pick("internalCostRateCents"),
          expectedExternalCostCents: pick("expectedExternalCostCents"),
        };
      }),
    [items, overrides],
  );

  const setOverride = useCallback(
    (itemId: string, prop: string, value: Override["value"] | undefined, base: Raw) => {
      const key = `${itemId}:${prop}`;
      if (value === undefined) return drop(setOverrides, key);
      setOverrides((current) => ({ ...current, [key]: { value, base } }));
    },
    [drop],
  );

  const groups = useMemo(() => [...new Set(items.map((i) => i.optionGroup).filter((g): g is string => !!g))], [items]);
  const billable = effective.filter((i) => !isDirectMedia(i));
  const sections = [
    { key: "ONE_TIME", heading: "Einmalige Leistungen", hint: null as string | null, numbered: true, items: billable.filter((i) => i.billing === "ONE_TIME") },
    { key: "MONTHLY", heading: "Monatliche Leistungen", hint: "Preise je Monat", numbered: true, items: billable.filter((i) => i.billing === "MONTHLY") },
    { key: "MEDIA", heading: "Werbebudget, direkt an die Plattform", hint: "Zahlt der Kunde selbst – nicht in den Summen, kein Agenturhonorar", numbered: false, items: effective.filter((i) => isDirectMedia(i)) },
  ].filter((section) => section.items.length > 0);
  const serverById = new Map(items.map((item) => [item.id, item]));
  const errorCount = Object.keys(errors).filter((key) => serverById.has(key.split(":")[0])).length;
  // Fortlaufende Nummern wie im Dokument: erst einmalige, dann monatliche Leistungen.
  const positions = new Map<string, number>();
  for (const section of sections) if (section.numbered) for (const item of section.items) positions.set(item.id, positions.size + 1);

  return (
    <div>
      <div className="mb-2 flex min-h-5 flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 className="text-md">Positionen</h2>
        <p role="status" aria-live="polite" className="flex items-center gap-1.5 text-xs text-ink-mute">
          {pending > 0 ? (
            <>
              <Spinner size={12} /> Speichert …
            </>
          ) : errorCount > 0 ? (
            <span className="font-medium text-red">{errorCount === 1 ? "Eine Eingabe ist nicht gespeichert" : `${errorCount} Eingaben sind nicht gespeichert`}</span>
          ) : saved ? (
            <>
              <Icon name="check" size={12} /> Alle Änderungen gespeichert
            </>
          ) : (
            "Änderungen werden beim Verlassen eines Felds gespeichert"
          )}
        </p>
      </div>

      {conflict && (
        <div role="alert" className="notice notice-bad mb-3">
          <Icon name="alert" className="mt-0.5 flex-none" />
          <div className="min-w-0">
            <p className="font-medium">Gleichzeitige Bearbeitung</p>
            <p className="mt-0.5">Dieses Angebot wurde inzwischen an anderer Stelle geändert. Laden Sie den aktuellen Stand, bevor Sie weiterarbeiten.</p>
            <button type="button" className="link mt-1" onClick={() => window.location.reload()}>
              Aktuellen Stand laden
            </button>
          </div>
        </div>
      )}

      <datalist id={groupListId}>
        {groups.map((group) => (
          <option key={group} value={group} />
        ))}
      </datalist>

      {items.length > 0 && (
        <div className={`hidden ${COLS} border-b border-line-strong pb-1.5 lg:grid`} aria-hidden="true">
          <span className="label">Pos</span>
          <span className={`label ${INSET}`}>Leistung</span>
          <span className={`label text-right ${INSET}`}>Menge</span>
          <span className={`label ${INSET}`}>Einheit</span>
          <span className={`label text-right ${INSET}`}>Einzelpreis</span>
          <span className={`label text-right ${INSET}`}>Rabatt %</span>
          <span className={`label text-right ${INSET}`}>USt %</span>
          <span className="label text-right">Netto</span>
          <span />
        </div>
      )}

      {sections.map((section) => (
        <section key={section.key} aria-label={section.heading}>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-line pb-1.5 pt-4">
            <h3 className="text-sm font-semibold text-ink">{section.heading}</h3>
            {section.hint && <span className="text-xs text-ink-mute">{section.hint}</span>}
          </div>
          {section.items.map((item, index) => (
            <PositionRow
              key={item.id}
              item={item}
              server={serverById.get(item.id) ?? item}
              pos={positions.get(item.id) ?? null}
              first={index === 0}
              last={index === section.items.length - 1}
              busy={!!busy[item.id]}
              open={!!open[item.id]}
              errors={errors}
              canCost={canCost}
              groupListId={groupListId}
              mandatoryGroupPick={!!item.optionGroup && item.selected && !effective.filter((i) => i.optionGroup === item.optionGroup).every((i) => i.isOptional)}
              onToggle={() => setOpen((current) => ({ ...current, [item.id]: !current[item.id] }))}
              onOpen={() => setOpen((current) => ({ ...current, [item.id]: true }))}
              onSave={save}
              onOverride={setOverride}
              onError={(field, message) => setErrors((current) => ({ ...current, [`${item.id}:${field}`]: message }))}
              onClean={(field) => drop(setErrors, `${item.id}:${field}`)}
              onRowOp={rowOp}
            />
          ))}
        </section>
      ))}

      {items.length === 0 ? (
        <EmptyState icon="list" title="Das Angebot hat noch keine Position." action={toolbar}>
          Beginnen Sie mit einer Leistung aus dem Katalog oder einem Paket. Es gelten die Preise zum Stichtag des Angebots; ein individueller Preis des Kunden hat Vorrang vor der Liste.
        </EmptyState>
      ) : (
        <>
          <div className="py-3">{toolbar}</div>
          <TotalsBlock items={effective} smallBusiness={smallBusiness} />
        </>
      )}
    </div>
  );
}

// ── Zeile ───────────────────────────────────────────────────────────────────

interface RowProps {
  /** Position mit den noch nicht gespeicherten Eingaben (für Netto und Kalkulation). */
  item: EditorItem;
  /** Gespeicherter Stand. */
  server: EditorItem;
  pos: number | null;
  first: boolean;
  last: boolean;
  busy: boolean;
  open: boolean;
  errors: Record<string, string>;
  canCost: boolean;
  groupListId: string;
  /** Vorgewählte Möglichkeit einer Pflichtvariante: lässt sich nur durch die Wahl einer anderen ändern. */
  mandatoryGroupPick: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onSave: (itemId: string, field: FieldName, value: string | boolean, before: Raw, revertKey?: string) => void;
  onOverride: (itemId: string, prop: string, value: Override["value"] | undefined, base: Raw) => void;
  onError: (field: FieldName, message: string) => void;
  onClean: (field: FieldName) => void;
  onRowOp: (item: EditorItem, op: RowOp) => void;
}

const FIELD_LABELS: Record<FieldName, string> = {
  title: "Bezeichnung",
  description: "Beschreibung",
  quantity: "Menge",
  unit: "Einheit",
  unitPrice: "Einzelpreis",
  discount: "Rabatt",
  taxRate: "Umsatzsteuer",
  isOptional: "Optional",
  optionGroup: "Variante",
  selected: "Vorauswahl",
  termMonths: "Mindestlaufzeit",
  includedRevisions: "Korrekturschleifen",
  mediaPayer: "Zahlweg",
  plannedHours: "Geplante Stunden",
  costRate: "Kostensatz",
  externalCost: "Fremdkosten",
};

function priceOrigin(item: EditorItem): { label: string; list: string | null; deviation: boolean } {
  const list = item.listPriceCents !== null && item.listPriceCents !== item.unitPriceCents ? `Liste ${formatMoneyPlain(item.listPriceCents)}` : null;
  if (!item.fromCatalog) return { label: "Freie Position", list: null, deviation: false };
  switch (item.priceSource) {
    case "LIST":
      return { label: "Listenpreis", list: null, deviation: false };
    case "TIER":
      return { label: "Staffelpreis", list: null, deviation: false };
    case "CUSTOMER":
      return { label: "Kundenpreis", list, deviation: false };
    case "MANUAL":
      return { label: "Manuell", list, deviation: true };
    default:
      return { label: "Kein Listenpreis", list: null, deviation: false };
  }
}

function PositionRow({ item, server, pos, first, last, busy, open, errors, canCost, groupListId, mandatoryGroupPick, onToggle, onOpen, onSave, onOverride, onError, onClean, onRowOp }: RowProps) {
  const detailsId = useId();
  const errorId = useId();
  const direct = isDirectMedia(item);
  const net = lineNet(item);
  const origin = priceOrigin(server);
  const selectable = server.isOptional || !!server.optionGroup;
  const name = server.title;

  const rowErrors = (Object.keys(FIELD_LABELS) as FieldName[]).filter((field) => errors[`${server.id}:${field}`]).map((field) => ({ field, message: errors[`${server.id}:${field}`] }));
  const invalid = (field: FieldName) => !!errors[`${server.id}:${field}`];

  const number = (prop: NumericProp, label: string, extra: Partial<NumberCellProps> = {}) => {
    const spec: Spec = SPECS[prop];
    const stored = (server[prop] ?? null) as number | null;
    return (
      <NumberCell
        server={stored}
        spec={spec}
        label={`${label} – ${name}`}
        invalid={invalid(spec.field)}
        describedBy={invalid(spec.field) ? errorId : undefined}
        onLive={(value) => onOverride(server.id, prop, value, stored)}
        onCommit={(text) => onSave(server.id, spec.field, text, stored)}
        onInvalid={(message) => onError(spec.field, message)}
        onClean={() => {
          onClean(spec.field);
          onOverride(server.id, prop, undefined, stored);
        }}
        {...extra}
      />
    );
  };

  const toggle = (prop: "isOptional" | "selected", field: FieldName, checked: boolean) => {
    onOverride(server.id, prop, checked, server[prop]);
    onSave(server.id, field, checked, server[prop], `${server.id}:${prop}`);
  };

  const summary: string[] = [];
  if (server.costKind === "THIRD_PARTY") summary.push("Fremdkosten");
  if (server.costKind === "MEDIA_BUDGET" && !direct) summary.push("Werbebudget über die Agentur – durchlaufend, kein Honorar");
  if (server.optionGroup) summary.push(`Variante „${server.optionGroup}“${server.isOptional ? " – optional" : ""}`);
  else if (server.isOptional) summary.push("Optional");
  if (server.billing === "MONTHLY" && !direct && server.termMonths) summary.push(`Mindestlaufzeit ${server.termMonths} ${server.termMonths === 1 ? "Monat" : "Monate"}`);
  if (server.billing === "ONE_TIME" && server.includedRevisions > 0) summary.push(`${server.includedRevisions} ${server.includedRevisions === 1 ? "Korrekturschleife" : "Korrekturschleifen"} enthalten`);

  const costing = canCost ? itemCosting(item) : null;
  const detailsLabel = direct ? "Zahlweg" : canCost ? "Optionen und Kalkulation" : "Optionen und Laufzeit";

  return (
    <div role="group" aria-label={`${pos ? `Position ${pos}` : "Werbebudget"}: ${name}`} aria-busy={busy} className={`grid ${COLS} border-b border-line py-2 ${busy ? "pointer-events-none opacity-50" : ""}`}>
      <div className="num col-start-1 row-start-1 pt-[6px] text-sm leading-5 text-ink-mute">{pos ?? "–"}</div>

      <div className="col-span-3 col-start-2 row-start-1 min-w-0 lg:col-span-1 lg:col-start-2">
        <GrowingText
          server={server.title}
          label={`Bezeichnung der Position ${pos ?? ""}`.trim()}
          invalid={invalid("title")}
          maxLength={200}
          singleParagraph
          className="font-medium"
          onCommit={(text) => onSave(server.id, "title", text, server.title)}
          onClean={() => onClean("title")}
        />
      </div>

      <div className="col-span-4 col-start-2 row-start-2 mt-0.5 min-w-0 lg:col-span-3 lg:col-start-2">
        <GrowingText
          server={server.description}
          label={`Beschreibung – ${name}`}
          invalid={invalid("description")}
          placeholder="Beschreibung – erscheint im Angebot unter der Bezeichnung"
          maxLength={4000}
          className="text-sm text-ink-soft"
          onCommit={(text) => onSave(server.id, "description", text, server.description)}
          onClean={() => onClean("description")}
        />
      </div>

      <label className="col-start-2 row-start-3 mt-2 block min-w-0 lg:col-start-3 lg:row-start-1 lg:mt-0">
        <span className="label mb-0.5 block text-right lg:hidden">Menge</span>
        {number("quantityMilli", "Menge")}
      </label>

      <label className="col-start-3 row-start-3 mt-2 block min-w-0 lg:col-start-4 lg:row-start-1 lg:mt-0">
        <span className="label mb-0.5 block lg:hidden">Einheit</span>
        <TextCell
          server={server.unit}
          label={`Einheit – ${name}`}
          invalid={invalid("unit")}
          maxLength={40}
          describedBy={invalid("unit") ? errorId : undefined}
          onCommit={(text) => onSave(server.id, "unit", text, server.unit)}
          onClean={() => onClean("unit")}
        />
      </label>

      {/* Preis mit Herkunft: steht über beide Zeilen, damit die Herkunft auch bei langer Bezeichnung am Preis bleibt. */}
      <div className="col-span-2 col-start-4 row-start-3 mt-2 min-w-0 lg:col-span-1 lg:col-start-5 lg:row-span-2 lg:row-start-1 lg:mt-0">
        <label className="block">
          <span className="label mb-0.5 block text-right lg:hidden">{direct ? "Budget" : "Einzelpreis"}</span>
          {number("unitPriceCents", direct ? "Budget" : "Einzelpreis")}
        </label>
        <p className={`mt-0.5 text-right text-xs leading-4 ${INSET}`}>
          <span className={origin.deviation ? "font-medium text-ink" : "text-ink-mute"}>{origin.label}</span>
          {origin.list && <span className="num block text-ink-mute">{origin.list}</span>}
        </p>
      </div>

      {direct ? (
        <>
          <div className={`col-start-6 row-start-1 hidden pt-[6px] text-right text-sm leading-5 text-ink-faint lg:block ${INSET}`} aria-hidden="true">
            –
          </div>
          <div className={`col-start-7 row-start-1 hidden pt-[6px] text-right text-sm leading-5 text-ink-faint lg:block ${INSET}`} aria-hidden="true">
            –
          </div>
        </>
      ) : (
        <>
          <label className="col-start-2 row-start-4 mt-2 block min-w-0 lg:col-start-6 lg:row-start-1 lg:mt-0">
            <span className="label mb-0.5 block text-right lg:hidden">Rabatt %</span>
            {number("discountBp", "Rabatt in Prozent", { placeholder: "0" })}
          </label>
          <label className="col-start-3 row-start-4 mt-2 block min-w-0 lg:col-start-7 lg:row-start-1 lg:mt-0">
            <span className="label mb-0.5 block text-right lg:hidden">USt %</span>
            {number("taxRateBp", "Umsatzsteuer in Prozent")}
          </label>
        </>
      )}

      {/* Netto mit Vorauswahl: rechtsbündig an der Kante der Summen; Überlänge läuft nach links. */}
      <div className="col-span-2 col-start-4 row-start-4 mt-2 flex min-w-0 flex-col items-end lg:col-span-1 lg:col-start-8 lg:row-span-2 lg:row-start-1 lg:mt-0">
        <span className="label mb-0.5 block lg:hidden">{direct ? "Budget gesamt" : "Netto"}</span>
        <span className={`num block pt-[6px] leading-5 max-lg:pt-[5px] ${direct || !item.selected ? "text-ink-mute" : "font-medium text-ink"}`}>{formatMoney(net)}</span>
        {selectable && (
          <label className="mt-1.5 inline-flex items-center gap-1.5 whitespace-nowrap text-xs leading-4 text-ink-soft" title={mandatoryGroupPick ? "In einer Pflichtvariante ist immer eine Möglichkeit vorgewählt. Wählen Sie eine andere vor, um zu wechseln." : undefined}>
            <input
              type="checkbox"
              className="check"
              checked={item.selected}
              disabled={mandatoryGroupPick}
              aria-label={`Vorgewählt – ${name}`}
              onChange={(event) => toggle("selected", "selected", event.currentTarget.checked)}
            />
            vorgewählt
          </label>
        )}
        {!item.selected && <span className="mt-0.5 whitespace-nowrap text-xs leading-4 text-ink-mute">nicht in der Summe</span>}
      </div>

      <div className="col-start-5 row-start-1 justify-self-end lg:col-start-9">
        <Menu trigger={<Icon name="more" />} triggerClassName="btn btn-quiet btn-icon btn-sm mt-px" label={`Aktionen für „${name}“`} width="w-64">
          {!first && (
            <button type="button" role="menuitem" className={menuItemClass} onClick={() => onRowOp(server, "up")}>
              <Icon name="chevron-up" size={14} /> Nach oben
            </button>
          )}
          {!last && (
            <button type="button" role="menuitem" className={menuItemClass} onClick={() => onRowOp(server, "down")}>
              <Icon name="chevron-down" size={14} /> Nach unten
            </button>
          )}
          <button type="button" role="menuitem" className={menuItemClass} onClick={() => onRowOp(server, "duplicate")}>
            <Icon name="copy" size={14} /> Kopieren
          </button>
          <button type="button" role="menuitem" className={menuItemClass} onClick={onOpen}>
            <Icon name="sliders" size={14} /> {detailsLabel}
          </button>
          {server.fromCatalog && server.priceSource === "MANUAL" && (
            <button type="button" role="menuitem" className={menuItemClass} onClick={() => onRowOp(server, "resetPrice")}>
              <Icon name="refresh" size={14} /> Listenpreis wiederherstellen
            </button>
          )}
          <button type="button" role="menuitem" className={`${menuItemClass} text-red hover:text-red focus-visible:text-red`} onClick={() => onRowOp(server, "remove")}>
            <Icon name="trash" size={14} /> Entfernen
          </button>
        </Menu>
      </div>

      {/* Faktenzeile: fasst zusammen, was unter den Optionen eingestellt ist, und klappt sie auf. */}
      <button
        type="button"
        className="group col-span-5 col-start-1 row-start-5 mt-1.5 grid min-w-0 grid-cols-subgrid items-start rounded-xs py-0.5 text-left text-xs leading-4 text-ink-mute hover:text-ink lg:col-span-8 lg:col-start-1 lg:row-start-3 lg:mt-1"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={onToggle}
      >
        <Icon name="chevron-right" size={12} className={`mt-0.5 transition-transform ${open ? "rotate-90" : ""}`} />
        <span className={`col-span-4 min-w-0 [overflow-wrap:anywhere] lg:col-span-7 ${INSET} max-lg:px-0`}>
          <span className="sr-only">{detailsLabel}: </span>
          {summary.length > 0 ? summary.join(" · ") : <span aria-hidden="true">{detailsLabel}</span>}
        </span>
      </button>

      {open && (
        <div id={detailsId} className="col-span-5 col-start-1 row-start-6 mt-1.5 min-w-0 rounded-sm border border-line bg-sheet px-3 py-3 lg:col-span-7 lg:col-start-2 lg:row-start-4">
          <div className={`grid gap-x-8 gap-y-4 ${canCost && !direct ? "md:grid-cols-2" : ""}`}>
            <fieldset className="min-w-0">
              <legend className="label mb-2">Im Angebot</legend>
              <div className="space-y-3">
                {!direct && (
                  <label className="flex items-start gap-2.5 text-sm text-ink">
                    <input type="checkbox" className="check mt-[3px]" checked={item.isOptional} onChange={(event) => toggle("isOptional", "isOptional", event.currentTarget.checked)} />
                    <span className="min-w-0">
                      Optional
                      <span className="block text-xs text-ink-mute">
                        {server.optionGroup ? "Gilt für die ganze Variante: Der Kunde muss keine der Möglichkeiten wählen." : "Der Kunde kann die Position im Angebot an- oder abwählen."}
                      </span>
                    </span>
                  </label>
                )}
                {!direct && (
                  <DetailField label="Variante" hint="Positionen mit demselben Namen sind Alternativen – der Kunde wählt eine davon.">
                    <TextCell
                      variant="field"
                      server={server.optionGroup ?? ""}
                      label={`Variante – ${name}`}
                      invalid={invalid("optionGroup")}
                      placeholder="z. B. Wartung"
                      maxLength={60}
                      list={groupListId}
                      onCommit={(text) => onSave(server.id, "optionGroup", text, server.optionGroup ?? null)}
                      onClean={() => onClean("optionGroup")}
                    />
                  </DetailField>
                )}
                {server.billing === "MONTHLY" && !direct && (
                  <DetailField label="Mindestlaufzeit in Monaten" hint="Leer = ohne Mindestlaufzeit.">
                    {number("termMonths", "Mindestlaufzeit in Monaten", { variant: "field" })}
                  </DetailField>
                )}
                {server.billing === "ONE_TIME" && server.costKind === "FEE" && (
                  <DetailField label="Enthaltene Korrekturschleifen">{number("includedRevisions", "Enthaltene Korrekturschleifen", { variant: "field" })}</DetailField>
                )}
                {server.costKind === "MEDIA_BUDGET" && (
                  <DetailField label="Zahlweg des Werbebudgets" hint={direct ? "Steht im Angebot getrennt und zählt nicht in die Summen." : "Wird über die Agentur abgerechnet und steht deshalb in den Summen – als durchlaufender Posten, nicht als Honorar."}>
                    <select
                      className="input input-sm"
                      aria-label={`Zahlweg – ${name}`}
                      value={item.mediaPayer ?? "CLIENT_DIRECT"}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        onOverride(server.id, "mediaPayer", value, server.mediaPayer ?? null);
                        onSave(server.id, "mediaPayer", value, server.mediaPayer ?? null, `${server.id}:mediaPayer`);
                      }}
                    >
                      <option value="CLIENT_DIRECT">Kunde zahlt direkt an die Plattform</option>
                      <option value="VIA_AGENCY">Über die Agentur (durchlaufend)</option>
                    </select>
                  </DetailField>
                )}
              </div>
            </fieldset>

            {canCost && !direct && costing && (
              <fieldset className="min-w-0">
                <legend className="label mb-2">Vorkalkulation – nur intern</legend>
                {server.costKind === "MEDIA_BUDGET" ? (
                  <p className="text-sm text-ink-mute">Werbebudget ist ein durchlaufender Posten und zählt nicht zum Deckungsbeitrag.</p>
                ) : (
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 gap-x-3 gap-y-3">
                      {server.costKind === "FEE" && (
                        <>
                          <DetailField label="Geplante Stunden">{number("plannedMinutes", "Geplante Stunden", { variant: "field", placeholder: "fehlt" })}</DetailField>
                          <DetailField label="Kostensatz je Stunde">{number("internalCostRateCents", "Interner Kostensatz je Stunde", { variant: "field", placeholder: "fehlt" })}</DetailField>
                        </>
                      )}
                      <DetailField label={server.costKind === "THIRD_PARTY" ? "Erwarteter Einkauf" : "Fremdkosten"}>
                        {number("expectedExternalCostCents", server.costKind === "THIRD_PARTY" ? "Erwarteter Einkauf" : "Fremdkosten", { variant: "field", placeholder: server.costKind === "THIRD_PARTY" ? "fehlt" : "keine" })}
                      </DetailField>
                    </div>
                    <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 border-t border-line pt-2 text-sm">
                      <dt className="text-ink-mute">Deckungsbeitrag</dt>
                      <dd className="num text-right">{costing.marginCents === null ? <span className="state state-warn">{costing.missing.join(", ")} fehlt</span> : formatMoney(costing.marginCents)}</dd>
                      {server.costKind === "FEE" && (
                        <>
                          <dt className="text-ink-mute">Effektiver Stundensatz</dt>
                          <dd className="num text-right">{costing.effectiveHourlyCents === null ? "–" : formatMoney(costing.effectiveHourlyCents)}</dd>
                        </>
                      )}
                    </dl>
                  </div>
                )}
              </fieldset>
            )}
          </div>
        </div>
      )}

      {rowErrors.length > 0 && (
        <ul id={errorId} role="alert" className={`col-span-4 col-start-2 row-start-7 mt-1.5 space-y-0.5 text-xs font-medium text-red lg:col-span-7 lg:col-start-2 lg:row-start-5 ${INSET} max-lg:px-0`}>
          {rowErrors.map((entry) => (
            <li key={entry.field}>
              {FIELD_LABELS[entry.field]}: {entry.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DetailField({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="mb-1 block text-xs font-medium text-ink-soft">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-ink-mute">{hint}</span>}
    </label>
  );
}

// ── Summen ──────────────────────────────────────────────────────────────────

function SumRow({ label, value, strong, muted, first }: { label: ReactNode; value: string; strong?: boolean; muted?: boolean; first?: boolean }) {
  return (
    <div className={`col-span-full grid grid-cols-subgrid lg:col-span-4 lg:col-start-5 ${strong ? "border-t border-ink py-1.5" : `py-1 ${first ? "" : "border-t border-line"}`}`}>
      <dt className={`min-w-0 lg:col-span-3 ${INSET} max-lg:px-0 ${strong ? "font-semibold text-ink" : muted ? "text-ink-mute" : "text-ink-soft"}`}>{label}</dt>
      <dd className={`num col-start-2 text-right lg:col-start-4 ${strong ? "font-semibold text-ink" : muted ? "text-ink-mute" : "text-ink"}`}>{value}</dd>
    </div>
  );
}

function SumGroup({ heading, totals, strongLabel, smallBusiness }: { heading: string; totals: Totals; strongLabel: string; smallBusiness: boolean }) {
  return (
    <div className={`grid ${SUM_COLS} text-sm`}>
      <p className={`label col-span-full pb-1 pt-3 lg:col-span-4 lg:col-start-5 ${INSET} max-lg:px-0`}>{heading}</p>
      <dl className="contents">
        <SumRow first label="Summe netto" value={formatMoney(totals.netCents)} />
        {!smallBusiness && totals.taxGroups.map((group) => <SumRow key={group.taxRateBp} label={`Umsatzsteuer ${formatPercent(group.taxRateBp)}`} value={formatMoney(group.taxCents)} />)}
        <SumRow strong label={strongLabel} value={formatMoney(smallBusiness ? totals.netCents : totals.grossCents)} />
      </dl>
    </div>
  );
}

function TotalsBlock({ items, smallBusiness }: { items: EditorItem[]; smallBusiness: boolean }) {
  const totals = quoteTotals(items);
  const chosen = items.filter((i) => i.selected && !isDirectMedia(i));
  const unchosen = items.filter((i) => !i.selected && !isDirectMedia(i)).length;
  const hasOneTime = chosen.some((i) => i.billing === "ONE_TIME");
  const hasMonthly = chosen.some((i) => i.billing === "MONTHLY");
  const media = totals.mediaDirectMonthlyCents + totals.mediaDirectOneTimeCents > 0;
  return (
    <div role="group" aria-label="Summen" className="border-t border-line-strong pb-1">
      {hasOneTime && <SumGroup heading="Einmalig" totals={totals.oneTime} strongLabel="Gesamtbetrag" smallBusiness={smallBusiness} />}
      {hasMonthly && <SumGroup heading="Monatlich" totals={totals.monthly} strongLabel="Monatlicher Betrag" smallBusiness={smallBusiness} />}
      {!hasOneTime && !hasMonthly && <p className="pt-3 text-right text-sm text-ink-mute">Noch keine Position in der Summe.</p>}
      {media && (
        <div className={`grid ${SUM_COLS} text-sm`}>
          <p className={`label col-span-full pb-1 pt-4 lg:col-span-4 lg:col-start-5 ${INSET} max-lg:px-0`}>Nicht Teil unserer Rechnung</p>
          <dl className="contents">
            {totals.mediaDirectMonthlyCents > 0 && <SumRow first muted label="Werbebudget je Monat, direkt an die Plattform" value={formatMoney(totals.mediaDirectMonthlyCents)} />}
            {totals.mediaDirectOneTimeCents > 0 && <SumRow first={totals.mediaDirectMonthlyCents === 0} muted label="Werbebudget einmalig, direkt an die Plattform" value={formatMoney(totals.mediaDirectOneTimeCents)} />}
          </dl>
          <p className={`col-span-full pt-0.5 text-xs text-ink-mute lg:col-span-4 lg:col-start-5 ${INSET} max-lg:px-0`}>Das Budget zahlt der Kunde selbst. Es ist kein Agenturhonorar und steht in keiner Summe.</p>
        </div>
      )}
      {unchosen > 0 && (
        <div className={`grid ${SUM_COLS}`}>
          <p className={`col-span-full pt-3 text-xs text-ink-mute lg:col-span-4 lg:col-start-5 ${INSET} max-lg:px-0`}>
            {unchosen === 1 ? "Eine Position ist nicht vorgewählt und zählt nicht in die Summen." : `${unchosen} Positionen sind nicht vorgewählt und zählen nicht in die Summen.`}
          </p>
        </div>
      )}
    </div>
  );
}
