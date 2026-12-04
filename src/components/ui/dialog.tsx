"use client";

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Icon } from "@/components/ui/icons";

interface DialogContextValue {
  close: () => void;
}

const DialogContext = createContext<DialogContextValue | null>(null);

export function useDialog(): DialogContextValue | null {
  return useContext(DialogContext);
}

interface DialogProps {
  /** Text oder Inhalt der auslösenden Schaltfläche. Entfällt, wenn der Dialog von außen geöffnet wird (`open`). */
  trigger?: ReactNode;
  triggerClassName?: string;
  triggerLabel?: string;
  title: string;
  description?: ReactNode;
  wide?: boolean;
  children: ReactNode;
  /** Wird beim Öffnen fokussiert, falls vorhanden: erstes Feld mit [data-autofocus]. */
  defaultOpen?: boolean;
  disabled?: boolean;
  /** Von außen gesteuert (z. B. aus einem Menü oder der Befehlssuche): ohne eigene Schaltfläche. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * Modaler Dialog auf Basis des nativen <dialog>-Elements: Fokusfalle, Escape und
 * Rückgabe des Fokus an den Auslöser übernimmt der Browser.
 */
export function Dialog({ trigger, triggerClassName = "btn btn-secondary", triggerLabel, title, description, wide, children, defaultOpen, disabled, open: controlledOpen, onOpenChange }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const [innerOpen, setInnerOpen] = useState(!!defaultOpen);
  const open = controlledOpen ?? innerOpen;
  const setOpen = useCallback(
    (value: boolean) => {
      if (controlledOpen === undefined) setInnerOpen(value);
      onOpenChange?.(value);
    },
    [controlledOpen, onOpenChange],
  );
  const titleId = useId();

  const close = useCallback(() => {
    ref.current?.close();
  }, []);

  useEffect(() => {
    if (open && ref.current && !ref.current.open) {
      ref.current.showModal();
      const target = ref.current.querySelector<HTMLElement>("[data-autofocus]");
      target?.focus();
    }
  }, [open]);

  return (
    <>
      {controlledOpen === undefined && (
        <button type="button" className={triggerClassName} onClick={() => setOpen(true)} aria-label={triggerLabel} aria-haspopup="dialog" disabled={disabled}>
          {trigger}
        </button>
      )}
      {open && (
        <dialog
          ref={ref}
          className={`dialog ${wide ? "dialog-wide" : ""}`}
          aria-labelledby={titleId}
          onClose={() => setOpen(false)}
          onClick={(e) => {
            if (e.target === ref.current) close();
          }}
        >
          <header className="flex items-start justify-between gap-4 border-b border-line px-5 py-3.5">
            <div className="min-w-0">
              <h2 id={titleId} className="text-lg">
                {title}
              </h2>
              {description && <p className="mt-0.5 text-sm text-ink-mute">{description}</p>}
            </div>
            <button type="button" onClick={close} className="btn btn-quiet btn-icon -mr-2 flex-none" aria-label="Dialog schließen">
              <Icon name="close" />
            </button>
          </header>
          <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <DialogContext.Provider value={{ close }}>{children}</DialogContext.Provider>
          </div>
        </dialog>
      )}
    </>
  );
}

/** Fußzeile eines Dialogformulars: Abbrechen links, Hauptaktion rechts. */
export function DialogActions({ children }: { children: ReactNode }) {
  const dialog = useDialog();
  return (
    <div className="mt-5 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
      {dialog && (
        <button type="button" className="btn btn-quiet" onClick={dialog.close}>
          Abbrechen
        </button>
      )}
      {children}
    </div>
  );
}
