"use client";

import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { captureCallAction, captureExpenseAction, capturePaymentAction, captureRequestAction, captureTaskAction, captureTimeAction } from "@/app/(intern)/_gemeinsam/schnell";
import { CAPTURE_EVENT, CAPTURE_KINDS, type CaptureKind } from "@/components/shell/capture-kinds";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Menu, menuItemClass } from "@/components/ui/menu";
import { formatMoney, formatMoneyPlain } from "@/lib/money";

interface Option {
  id: string;
  label: string;
}

interface CaptureOptions {
  orders: Option[];
  companies: Option[];
  people: { id: string; name: string }[];
  invoices: (Option & { openCents: number })[];
  timeKinds: { value: string; label: string }[];
  activityTypes: string[];
  expenseCategories: string[];
}

/** Auftrag oder Kunde, in dem gerade gearbeitet wird – aus der Adresse. */
function contextFromPath(pathname: string): { orderId: string | null; companyId: string | null } {
  const match = /^\/(auftraege|kunden)\/([A-Za-z0-9_-]{8,64})(?:\/|$)/.exec(pathname);
  if (!match || match[2] === "neu") return { orderId: null, companyId: null };
  return match[1] === "auftraege" ? { orderId: match[2], companyId: null } : { orderId: null, companyId: match[2] };
}

/**
 * Schnellerfassung in der Kopfleiste: Telefonnotiz, Aufgabe, Zeit, Kundenwunsch, Ausgabe und
 * Zahlungseingang – von jeder Seite aus, mit dem Auftrag oder Kunden der aktuellen Seite als Vorgabe.
 */
export function QuickCapture({ kinds, today, userId }: { kinds: CaptureKind[]; /** Heutiger Kalendertag (JJJJ-MM-TT) aus Sicht der Agentur. */ today: string; userId: string }) {
  const pathname = usePathname();
  const [kind, setKind] = useState<CaptureKind | null>(null);
  const [options, setOptions] = useState<CaptureOptions | null>(null);
  const [failed, setFailed] = useState(false);
  const loading = useRef(false);
  const context = contextFromPath(pathname);

  const load = useCallback((orderId: string | null) => {
    if (loading.current) return;
    loading.current = true;
    setFailed(false);
    fetch(`/api/schnell/optionen${orderId ? `?auftrag=${encodeURIComponent(orderId)}` : ""}`, { cache: "no-store" })
      .then((response) => (response.ok ? (response.json() as Promise<CaptureOptions>) : Promise.reject(new Error(String(response.status)))))
      .then((data) => setOptions(data))
      .catch(() => setFailed(true))
      .finally(() => {
        loading.current = false;
      });
  }, []);

  const start = useCallback(
    (next: CaptureKind) => {
      if (!kinds.includes(next)) return;
      setKind(next);
      load(contextFromPath(window.location.pathname).orderId);
    },
    [kinds, load],
  );

  useEffect(() => {
    const onCapture = (event: Event) => {
      const detail = (event as CustomEvent<CaptureKind>).detail;
      if (detail) start(detail);
    };
    window.addEventListener(CAPTURE_EVENT, onCapture);
    return () => window.removeEventListener(CAPTURE_EVENT, onCapture);
  }, [start]);

  if (kinds.length === 0) return null;
  const meta = kind ? CAPTURE_KINDS[kind] : null;
  const orderTarget = options && context.orderId && options.orders.some((o) => o.id === context.orderId) ? `o:${context.orderId}` : "";
  const companyTarget = options && context.companyId && options.companies.some((c) => c.id === context.companyId) ? `c:${context.companyId}` : "";
  const target = orderTarget || companyTarget;

  return (
    <>
      <Menu
        trigger={
          <>
            <Icon name="plus" />
            <span className="hidden sm:inline">Erfassen</span>
          </>
        }
        triggerClassName="btn btn-secondary btn-sm max-sm:w-8 max-sm:px-0"
        label="Schnell erfassen"
        width="w-64"
      >
        {kinds.map((k) => (
          <button key={k} type="button" role="menuitem" className={menuItemClass} onClick={() => start(k)}>
            <Icon name={CAPTURE_KINDS[k].icon} className="text-ink-mute" />
            {CAPTURE_KINDS[k].label}
          </button>
        ))}
      </Menu>
      {kind && meta && (
        <Dialog key={kind} open onOpenChange={(open) => !open && setKind(null)} title={meta.title} description={meta.description}>
          {!options ? (
            failed ? (
              <div className="notice notice-bad">
                <Icon name="alert" className="mt-0.5 flex-none" />
                <div>
                  <p className="font-medium">Die Auswahllisten konnten nicht geladen werden.</p>
                  <button type="button" className="link mt-1" onClick={() => load(context.orderId)}>
                    Erneut versuchen
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3" aria-busy="true" aria-label="Wird geladen">
                <div className="skeleton h-9" />
                <div className="skeleton h-9" />
                <div className="skeleton h-20" />
              </div>
            )
          ) : (
            <Focused>
              {kind === "call" ? (
                <CallForm options={options} target={target} />
              ) : kind === "request" ? (
                <RequestForm options={options} target={target} />
              ) : kind === "task" ? (
                <TaskForm options={options} target={orderTarget} userId={userId} />
              ) : kind === "time" ? (
                <TimeForm options={options} target={target} today={today} />
              ) : kind === "expense" ? (
                <ExpenseForm options={options} target={target} today={today} />
              ) : (
                <PaymentForm options={options} today={today} />
              )}
            </Focused>
          )}
        </Dialog>
      )}
    </>
  );
}

/** Setzt den Fokus auf das erste Feld, sobald das Formular nach dem Laden der Listen erscheint. */
function Focused({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
  }, []);
  return <div ref={ref}>{children}</div>;
}

function TargetSelect({ options, label, required, defaultValue, emptyLabel, companies = true, hint }: { options: CaptureOptions; label: string; required?: boolean; defaultValue: string; emptyLabel?: string; companies?: boolean; hint?: string }) {
  return (
    <SelectField label={label} name="target" required={required} defaultValue={defaultValue} hint={hint}>
      {required ? (
        <option value="" disabled>
          Bitte wählen …
        </option>
      ) : (
        <option value="">{emptyLabel}</option>
      )}
      {options.orders.length > 0 && (
        <optgroup label="Aufträge">
          {options.orders.map((o) => (
            <option key={o.id} value={`o:${o.id}`}>
              {o.label}
            </option>
          ))}
        </optgroup>
      )}
      {companies && options.companies.length > 0 && (
        <optgroup label="Kunden">
          {options.companies.map((c) => (
            <option key={c.id} value={`c:${c.id}`}>
              {c.label}
            </option>
          ))}
        </optgroup>
      )}
    </SelectField>
  );
}

function CallForm({ options, target }: { options: CaptureOptions; target: string }) {
  return (
    <ActionForm action={captureCallAction} className="space-y-3">
      <TargetSelect options={options} label="Auftrag oder Kunde" required defaultValue={target} />
      <Field label="Gesprächspartner" name="partner" maxLength={120} autoComplete="off" />
      <TextArea label="Worum ging es?" name="note" required rows={4} maxLength={4000} data-autofocus />
      <div className="grid gap-3 border-t border-line pt-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <Field label="Zugesagt" name="commitment" maxLength={200} hint="Erscheint mit Termin in Ihrem Tagesplan." autoComplete="off" />
        <Field label="bis" name="commitmentDue" type="date" />
      </div>
      <DialogActions>
        <SubmitButton>Telefonnotiz speichern</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}

function RequestForm({ options, target }: { options: CaptureOptions; target: string }) {
  return (
    <ActionForm action={captureRequestAction} className="space-y-3">
      <TargetSelect options={options} label="Auftrag oder Kunde" required defaultValue={target} />
      <Field label="Von wem" name="from" maxLength={120} autoComplete="off" />
      <TextArea label="Was wird gewünscht?" name="request" required rows={4} maxLength={4000} data-autofocus />
      <DialogActions>
        <SubmitButton>Kundenwunsch festhalten</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}

function TaskForm({ options, target, userId }: { options: CaptureOptions; target: string; userId: string }) {
  return (
    <ActionForm action={captureTaskAction} className="space-y-3">
      <Field label="Aufgabe" name="title" required maxLength={200} autoComplete="off" data-autofocus />
      <TargetSelect options={options} label="Auftrag" defaultValue={target} emptyLabel="Ohne Auftrag (intern)" companies={false} />
      <div className="grid gap-3 sm:grid-cols-2">
        {options.people.length > 1 ? (
          <SelectField label="Zuständig" name="assigneeId" defaultValue={userId}>
            {options.people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </SelectField>
        ) : (
          <input type="hidden" name="assigneeId" value={userId} />
        )}
        <Field label="Fällig am" name="dueDate" type="date" />
        <Field label="Aufwand in Stunden" name="estimate" inputMode="decimal" placeholder="1,5" autoComplete="off" />
      </div>
      <TextArea label="Beschreibung" name="description" rows={3} maxLength={4000} />
      <DialogActions>
        <SubmitButton>Aufgabe anlegen</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}

function TimeForm({ options, target, today }: { options: CaptureOptions; target: string; today: string }) {
  return (
    <ActionForm action={captureTimeAction} className="space-y-3">
      <TargetSelect options={options} label="Auftrag oder Kunde" defaultValue={target} emptyLabel="Ohne Bezug (intern)" />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Dauer" name="minutes" required inputMode="decimal" placeholder="1,5 oder 1:30" hint="In Stunden." autoComplete="off" data-autofocus />
        <Field label="Datum" name="date" type="date" required defaultValue={today} max={today} />
        <SelectField label="Art" name="kind" defaultValue={target ? "BILLABLE" : "INTERNAL"}>
          {options.timeKinds.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </SelectField>
        <SelectField label="Tätigkeit" name="activityType" defaultValue={options.activityTypes[0]}>
          {options.activityTypes.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </SelectField>
      </div>
      <Field label="Woran gearbeitet" name="description" required maxLength={500} autoComplete="off" />
      <DialogActions>
        <SubmitButton>Zeit buchen</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}

function ExpenseForm({ options, target, today }: { options: CaptureOptions; target: string; today: string }) {
  return (
    <ActionForm action={captureExpenseAction} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Lieferant" name="vendor" required maxLength={160} autoComplete="off" data-autofocus />
        <SelectField label="Kategorie" name="category" defaultValue={options.expenseCategories[0]}>
          {options.expenseCategories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </SelectField>
        <Field label="Netto in €" name="net" required inputMode="decimal" placeholder="0,00" autoComplete="off" />
        <Field label="Vorsteuer in €" name="tax" inputMode="decimal" placeholder="0,00" autoComplete="off" />
        <Field label="Belegdatum" name="date" type="date" required defaultValue={today} max={today} />
        <Field label="Belegnummer" name="vendorInvoiceNo" maxLength={80} autoComplete="off" />
      </div>
      <TargetSelect options={options} label="Auftrag oder Kunde" defaultValue={target} emptyLabel="Ohne Bezug (Agenturkosten)" />
      <CheckField label="Wird dem Kunden weiterberechnet" name="rebillable" />
      <Field label="Wofür" name="description" maxLength={1000} autoComplete="off" />
      <DialogActions>
        <SubmitButton>Ausgabe erfassen</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}

function PaymentForm({ options, today }: { options: CaptureOptions; today: string }) {
  const amount = useRef<HTMLInputElement>(null);
  const [invoiceId, setInvoiceId] = useState("");
  const invoice = options.invoices.find((i) => i.id === invoiceId) ?? null;
  return (
    <ActionForm action={capturePaymentAction} className="space-y-3">
      <SelectField
        label="Rechnung"
        name="invoiceId"
        value={invoiceId}
        onChange={(event) => {
          const next = event.target.value;
          setInvoiceId(next);
          const chosen = options.invoices.find((i) => i.id === next);
          // Offenen Betrag vorschlagen, solange noch nichts eingetragen ist.
          if (chosen && amount.current && !amount.current.value.trim()) amount.current.value = formatMoneyPlain(chosen.openCents);
        }}
        hint={invoice ? `Offen: ${formatMoney(invoice.openCents)}. Ein höherer Eingang bleibt mit dem Rest unzugeordnet.` : options.invoices.length === 0 ? "Zurzeit ist keine Rechnung offen." : undefined}
      >
        <option value="">Noch nicht zuordnen</option>
        {options.invoices.map((i) => (
          <option key={i.id} value={i.id}>
            {i.label} · offen {formatMoney(i.openCents)}
          </option>
        ))}
      </SelectField>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field ref={amount} label="Betrag in €" name="amount" required inputMode="decimal" placeholder="0,00" autoComplete="off" data-autofocus />
        <Field label="Eingegangen am" name="receivedOn" type="date" required defaultValue={today} max={today} />
      </div>
      <Field label="Zahler" name="payerName" maxLength={160} autoComplete="off" />
      <Field label="Verwendungszweck" name="reference" maxLength={200} autoComplete="off" />
      <DialogActions>
        <SubmitButton>Zahlungseingang buchen</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}
