"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { Icon } from "@/components/ui/icons";

interface FullscreenProps {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Zusatz neben dem Titel, z. B. „Version 2“. */
  meta?: ReactNode;
  /** Die Bühne (`ProofStage` mit `fill`). */
  children: ReactNode;
}

/**
 * Große Ansicht eines Entwurfs über den ganzen Bildschirm – zum genauen Hinsehen und zum
 * Markieren einer Stelle auf kleinen Displays. Escape oder „Schließen“ führt zurück.
 */
export function ProofFullscreen({ open, onClose, title, meta, children }: FullscreenProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none flex-col border-0 bg-paper p-0 text-ink open:flex backdrop:bg-ink/40"
    >
      {open && (
        <>
          <header className="flex flex-none items-center gap-3 border-b border-line bg-sheet px-3 py-2">
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="truncate text-md">
                {title}
              </h2>
              {meta && <p className="truncate text-xs text-ink-mute">{meta}</p>}
            </div>
            <button type="button" className="btn btn-secondary flex-none" onClick={() => ref.current?.close()} data-autofocus>
              <Icon name="close" size={13} />
              Schließen
            </button>
          </header>
          <div className="min-h-0 flex-1">{children}</div>
        </>
      )}
    </dialog>
  );
}
