"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { CAPTURE_EVENT, CAPTURE_KINDS, type CaptureKind } from "@/components/shell/capture-kinds";
import { Spinner } from "@/components/ui/form";
import { Icon, type IconName } from "@/components/ui/icons";
import type { SearchGroup } from "@/server/search";

export interface PaletteLink {
  href: string;
  label: string;
  icon: IconName;
  keywords?: string;
}

interface Item {
  id: string;
  group: string;
  label: string;
  sub?: string;
  icon: IconName;
  run: () => void;
}

const GROUP_ICONS: Record<SearchGroup["key"], IconName> = {
  kunden: "building",
  kontakte: "user",
  auftraege: "folder",
  angebote: "file",
  rechnungen: "receipt",
  dateien: "files",
  entscheidungen: "flag",
};

const noSubscription = () => () => {};
const isApple = () => /Mac|iPhone|iPad/.test(navigator.platform);

function matches(haystack: string, words: string[]): boolean {
  const text = haystack.toLowerCase();
  return words.every((word) => text.includes(word));
}

/**
 * Suche und Befehle über die Tastatur (Strg/⌘ + K oder „/“). Befehle und Navigation filtert der
 * Browser; Treffer aus den Daten liefert der Server – nur das, was der Benutzer auch öffnen darf.
 */
export function CommandPalette({ links, captures }: { links: PaletteLink[]; captures: CaptureKind[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [groups, setGroups] = useState<SearchGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const ticket = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const listId = useId();
  const apple = useSyncExternalStore(noSubscription, isApple, () => false);

  const close = useCallback(() => dialogRef.current?.close(), []);

  useEffect(() => {
    if (open && dialogRef.current && !dialogRef.current.open) {
      dialogRef.current.showModal();
      inputRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const own = dialogRef.current?.open ?? false;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
        // Nicht über einem anderen geöffneten Dialog: dort gingen Eingaben verloren.
        if (!own && document.querySelector("dialog[open]")) return;
        event.preventDefault();
        if (own) dialogRef.current?.close();
        else setOpen(true);
        return;
      }
      if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !own) {
        const el = event.target as HTMLElement | null;
        if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
        if (document.querySelector("dialog[open]")) return;
        event.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const onQuery = (value: string) => {
    setQuery(value);
    setActive(0);
    window.clearTimeout(timer.current);
    const q = value.trim();
    const mine = ++ticket.current;
    if (q.length < 2) {
      setGroups([]);
      setLoading(false);
      setFailed(false);
      return;
    }
    setLoading(true);
    timer.current = window.setTimeout(() => {
      fetch(`/api/suche?q=${encodeURIComponent(q)}`, { cache: "no-store" })
        .then((response) => (response.ok ? (response.json() as Promise<{ groups: SearchGroup[] }>) : Promise.reject(new Error(String(response.status)))))
        .then((data) => {
          if (ticket.current !== mine) return;
          setGroups(data.groups);
          setFailed(false);
          setLoading(false);
        })
        .catch(() => {
          if (ticket.current !== mine) return;
          setGroups([]);
          setFailed(true);
          setLoading(false);
        });
    }, 160);
  };

  const onClosed = () => {
    window.clearTimeout(timer.current);
    ticket.current++;
    setOpen(false);
    setQuery("");
    setGroups([]);
    setLoading(false);
    setFailed(false);
    setActive(0);
  };

  const q = query.trim();
  const items = useMemo<Item[]>(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const go = (href: string) => () => router.push(href);
    const list: Item[] = [];
    for (const kind of captures) {
      const meta = CAPTURE_KINDS[kind];
      if (words.length && !matches(`${meta.title} ${meta.label} ${meta.keywords} erfassen`, words)) continue;
      list.push({ id: `erfassen-${kind}`, group: "Erfassen", label: meta.title, icon: meta.icon, run: () => window.dispatchEvent(new CustomEvent(CAPTURE_EVENT, { detail: kind })) });
    }
    for (const link of links) {
      if (words.length && !matches(`${link.label} ${link.keywords ?? ""}`, words)) continue;
      list.push({ id: `gehe-${link.href}`, group: "Gehe zu", label: link.label, icon: link.icon, run: go(link.href) });
    }
    for (const group of groups) {
      for (const hit of group.hits) list.push({ id: `${group.key}-${hit.id}`, group: group.label, label: hit.title, sub: hit.sub, icon: GROUP_ICONS[group.key], run: go(hit.href) });
    }
    if (q.length >= 2) list.push({ id: "alle", group: "Suche", label: `Alle Treffer für „${q}“ anzeigen`, icon: "search", run: go(`/suche?q=${encodeURIComponent(q)}`) });
    return list;
  }, [q, captures, links, groups, router]);

  const current = Math.min(active, items.length - 1);

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>("[aria-selected='true']")?.scrollIntoView({ block: "nearest" });
  }, [open, current]);

  const run = (item: Item | undefined) => {
    if (!item) return;
    close();
    item.run();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length === 0) return;
      setActive(event.key === "ArrowDown" ? (current + 1) % items.length : (current - 1 + items.length) % items.length);
    } else if (event.key === "Home" && items.length > 0 && !query) {
      event.preventDefault();
      setActive(0);
    } else if (event.key === "End" && items.length > 0 && !query) {
      event.preventDefault();
      setActive(items.length - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      run(items[current]);
    }
  };

  const shortcut = apple ? "⌘K" : "Strg K";

  return (
    <>
      <button
        type="button"
        className="btn btn-quiet btn-sm max-xl:w-8 max-xl:px-0 xl:gap-2 xl:border-line-strong xl:bg-white/50 xl:pr-1.5 xl:text-ink-mute"
        onClick={() => setOpen(true)}
        aria-label="Suchen und Befehle"
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+K Meta+K"
        title={`Suchen und Befehle (${shortcut})`}
      >
        <Icon name="search" />
        <span className="hidden xl:inline">Suchen</span>
        <span className="kbd ml-3 hidden xl:inline-flex" aria-hidden="true">
          {shortcut}
        </span>
      </button>
      {open && (
        <dialog
          ref={dialogRef}
          aria-label="Suchen und Befehle"
          onClose={onClosed}
          onClick={(event) => {
            if (event.target === dialogRef.current) close();
          }}
          className="mx-auto mb-0 mt-[11vh] max-h-[min(36rem,calc(100dvh-14vh))] w-[min(40rem,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-lg border border-line-strong bg-sheet p-0 shadow-overlay backdrop:bg-ink/30 open:flex max-sm:mt-3 max-sm:max-h-[calc(100dvh-1.5rem)]"
        >
          <div className="flex items-center gap-2.5 border-b border-line px-3.5">
            <Icon name="search" className="flex-none text-ink-mute" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={items[current] ? `${listId}-${current}` : undefined}
              aria-autocomplete="list"
              aria-label="Suchbegriff oder Befehl"
              placeholder="Name, Nummer oder Befehl"
              value={query}
              onChange={(event) => onQuery(event.target.value)}
              onKeyDown={onKeyDown}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="go"
              className="h-12 min-w-0 flex-1 bg-transparent text-md text-ink outline-none placeholder:text-ink-faint"
            />
            {loading && (
              <span className="flex-none text-ink-mute" role="status" aria-label="Suche läuft">
                <Spinner />
              </span>
            )}
            <button type="button" onClick={close} className="btn btn-quiet btn-icon -mr-1.5 flex-none sm:hidden" aria-label="Schließen">
              <Icon name="close" />
            </button>
          </div>
          <div ref={listRef} id={listId} role="listbox" aria-label="Ergebnisse" className="scrollbar-thin min-h-0 flex-1 overflow-y-auto pb-1.5">
            {items.map((item, index) => {
              const selected = index === current;
              const heading = index === 0 || items[index - 1].group !== item.group;
              return (
                <div key={item.id} role="presentation">
                  {heading && (
                    <p className="label px-3.5 pb-1 pt-3" role="presentation">
                      {item.group}
                    </p>
                  )}
                  <div
                    id={`${listId}-${index}`}
                    role="option"
                    aria-selected={selected}
                    onMouseMove={() => !selected && setActive(index)}
                    onClick={() => run(item)}
                    className={`mx-1.5 flex cursor-pointer items-center gap-3 rounded-sm px-2 py-1.5 ${selected ? "bg-well text-ink" : "text-ink-soft"}`}
                  >
                    <Icon name={item.icon} className={`flex-none ${selected ? "text-cobalt" : "text-ink-mute"}`} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-base font-medium">{item.label}</span>
                      {item.sub && <span className="block truncate text-sm text-ink-mute">{item.sub}</span>}
                    </span>
                    {selected && (
                      <span className="kbd flex-none max-sm:hidden" aria-hidden="true">
                        ↵
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
            {failed && <p className="px-3.5 pt-3 text-sm text-red">Die Suche ist gerade nicht erreichbar. Befehle und Navigation funktionieren weiter.</p>}
            {!failed && !loading && q.length >= 2 && groups.length === 0 && <p className="px-3.5 pt-3 text-sm text-ink-mute">Keine Treffer in Kunden, Aufträgen, Belegen und Dateien.</p>}
            {q.length === 1 && <p className="px-3.5 pt-3 text-sm text-ink-mute">Ab zwei Zeichen wird in Kunden, Aufträgen, Belegen und Dateien gesucht.</p>}
          </div>
          <div className="flex items-center gap-4 border-t border-line px-3.5 py-2 text-xs text-ink-mute max-sm:hidden" aria-hidden="true">
            <span className="flex items-center gap-1">
              <span className="kbd">↑</span>
              <span className="kbd">↓</span> wählen
            </span>
            <span className="flex items-center gap-1">
              <span className="kbd">↵</span> öffnen
            </span>
            <span className="ml-auto flex items-center gap-1">
              <span className="kbd">Esc</span> schließen
            </span>
          </div>
        </dialog>
      )}
    </>
  );
}
