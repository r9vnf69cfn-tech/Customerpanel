"use client";

import { useState, useTransition, type FormEvent } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, Spinner, SubmitButton } from "@/components/ui/form";
import { toast } from "@/components/ui/toast";
import { confirmTwoFactorAction, disableTwoFactorAction, renewBackupCodesAction, startTwoFactorAction, type TwoFactorSetup } from "./actions";

function CodeList({ codes }: { codes: string[] }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      toast.ok("Codes in die Zwischenablage kopiert.");
    } catch {
      toast.error("Kopieren ist in diesem Browser nicht möglich. Bitte schreiben Sie die Codes ab.");
    }
  };
  return (
    <>
      <ul className="num mt-3 grid grid-cols-2 gap-x-6 gap-y-1 text-md sm:grid-cols-3" data-testid="backup-codes">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <button type="button" className="btn btn-secondary btn-sm mt-3" onClick={copy}>
        Codes kopieren
      </button>
    </>
  );
}

/** Neue Wiederherstellungscodes: einmal sichtbar, zum Abschreiben oder Kopieren. */
function BackupCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  return (
    <div className="border-y border-line-strong py-4">
      <h3 className="text-md">Wiederherstellungscodes sichern</h3>
      <p className="mt-1 text-sm text-ink-soft">
        Mit einem dieser Codes melden Sie sich an, wenn Ihr Telefon nicht zur Hand ist. Jeder Code gilt einmal. Bewahren Sie die Codes getrennt vom Telefon auf – sie werden nur jetzt angezeigt.
      </p>
      <CodeList codes={codes} />
      <div className="mt-4">
        <button type="button" className="btn btn-primary" onClick={onDone}>
          Codes sind gesichert
        </button>
      </div>
    </div>
  );
}

/** Fragt das Passwort ab und ruft damit eine Aktion, die Daten zurückgibt (Einrichtung, neue Codes). */
function PasswordStep<T>({ run, submitLabel, pendingLabel, onData, onCancel }: { run: (input: { password: string }) => Promise<{ ok: true; data?: T } | { ok: false; error: string }>; submitLabel: string; pendingLabel: string; onData: (data: T) => void; onCancel?: () => void }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const password = String(new FormData(event.currentTarget).get("password") ?? "");
    if (!password) {
      setError("Bitte Ihr Passwort eingeben.");
      return;
    }
    setError(null);
    startTransition(async () => {
      try {
        const result = await run({ password });
        if (!result.ok) setError(result.error);
        else if (result.data) onData(result.data);
      } catch {
        setError("Die Aktion konnte nicht übertragen werden. Bitte versuchen Sie es erneut.");
      }
    });
  };
  return (
    <form onSubmit={submit} noValidate className="grid gap-3">
      <Field label="Ihr Passwort" name="password" type="password" required autoComplete="current-password" data-autofocus autoFocus={!onCancel ? undefined : true} aria-invalid={error ? true : undefined} hint="Zur Bestätigung, dass Sie es sind." />
      {error && (
        <p role="alert" className="text-sm text-red">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending && <Spinner />}
          {pending ? pendingLabel : submitLabel}
        </button>
        {onCancel && (
          <button type="button" className="btn btn-quiet" onClick={onCancel} disabled={pending}>
            Abbrechen
          </button>
        )}
      </div>
    </form>
  );
}

/**
 * Anmeldung in zwei Schritten: einrichten (Passwort → QR-Code/Geheimnis → Code bestätigen →
 * Wiederherstellungscodes sichern), neue Codes erzeugen, abschalten nur mit Passwort.
 */
export function TwoFactorSettings({ enabled, notice }: { enabled: boolean; notice?: string | null }) {
  const [step, setStep] = useState<"idle" | "password" | "confirm">("idle");
  const [setup, setSetup] = useState<TwoFactorSetup | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [renewOpen, setRenewOpen] = useState(false);

  if (codes) return <BackupCodes codes={codes} onDone={() => setCodes(null)} />;

  if (enabled) {
    return (
      <div>
        {notice && <p className="notice notice-ok mb-3">{notice}</p>}
        <p className="text-base text-ink">
          <span className="state state-ok">Eingeschaltet</span>
          <span className="ml-2 text-ink-soft">Nach dem Passwort fragt die Anmeldung nach einem Code aus Ihrer Authenticator-App.</span>
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Dialog title="Neue Wiederherstellungscodes" description="Die bisherigen Codes gelten danach nicht mehr." open={renewOpen} onOpenChange={setRenewOpen}>
            <PasswordStep
              run={renewBackupCodesAction}
              submitLabel="Neue Codes erzeugen"
              pendingLabel="Wird erzeugt …"
              onData={(data: { backupCodes: string[] }) => {
                setRenewOpen(false);
                setCodes(data.backupCodes);
              }}
            />
          </Dialog>
          <button type="button" className="btn btn-secondary" onClick={() => setRenewOpen(true)}>
            Neue Wiederherstellungscodes erzeugen
          </button>
          <Dialog trigger="Zweiten Schritt abschalten" triggerClassName="btn btn-quiet" title="Zweiten Schritt abschalten" description="Danach genügt wieder das Passwort. Ihr Konto ist damit schlechter geschützt.">
            <ActionForm action={disableTwoFactorAction} className="grid gap-3">
              <Field label="Ihr Passwort" name="password" type="password" required autoComplete="current-password" data-autofocus />
              <DialogActions>
                <SubmitButton className="btn btn-danger" pendingLabel="Wird abgeschaltet …">
                  Abschalten
                </SubmitButton>
              </DialogActions>
            </ActionForm>
          </Dialog>
        </div>
      </div>
    );
  }

  if (step === "confirm" && setup) {
    return (
      <div className="border-y border-line-strong py-4">
        <ol className="grid gap-5">
          <li>
            <h3 className="text-md">1. Code in der App hinterlegen</h3>
            <p className="mt-1 text-sm text-ink-soft">Öffnen Sie eine Authenticator-App (zum Beispiel Aegis, 2FAS, Google oder Microsoft Authenticator) und lesen Sie den QR-Code ein.</p>
            <div className="mt-3 flex flex-wrap items-start gap-5">
              {/* eslint-disable-next-line @next/next/no-img-element -- eingebettetes, gerade erzeugtes Bild */}
              <img src={setup.qr} alt="QR-Code für die Authenticator-App" width={176} height={176} className="h-44 w-44 flex-none border border-line bg-white" />
              <div className="min-w-0 max-w-xs">
                <p className="label">Oder von Hand eintragen</p>
                <p className="num mt-1 text-md [overflow-wrap:anywhere] [white-space:normal]" data-testid="totp-secret">
                  {setup.secret.replace(/(.{4})/g, "$1 ").trim()}
                </p>
                <p className="mt-2 text-sm text-ink-mute">Art: zeitbasiert, 6 Ziffern, 30 Sekunden. Dieses Geheimnis wird nur jetzt angezeigt – geben Sie es nicht weiter.</p>
              </div>
            </div>
          </li>
          <li>
            <h3 className="text-md">2. Wiederherstellungscodes sichern</h3>
            <p className="mt-1 text-sm text-ink-soft">Mit einem dieser Codes melden Sie sich an, wenn Ihr Telefon nicht zur Hand ist. Jeder Code gilt einmal. Bewahren Sie die Codes getrennt vom Telefon auf – sie werden nur jetzt angezeigt.</p>
            <CodeList codes={setup.backupCodes} />
          </li>
          <li>
            <h3 className="text-md">3. Mit einem Code aus der App bestätigen</h3>
            <ActionForm action={confirmTwoFactorAction} className="mt-2 grid max-w-xs gap-3" closeOnSuccess={false}>
              <Field label="Code aus der App" name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required autoFocus />
              <div className="flex flex-wrap gap-2">
                <SubmitButton pendingLabel="Wird geprüft …">Code bestätigen und einschalten</SubmitButton>
                <button
                  type="button"
                  className="btn btn-quiet"
                  onClick={() => {
                    setSetup(null);
                    setStep("idle");
                  }}
                >
                  Abbrechen
                </button>
              </div>
            </ActionForm>
            <p className="mt-2 text-sm text-ink-mute">Bis zur Bestätigung bleibt die Anmeldung unverändert. Danach wird die Seite neu geladen; Geheimnis und Codes sind dann nicht mehr abrufbar.</p>
          </li>
        </ol>
      </div>
    );
  }

  return (
    <div>
      {notice && <p className="notice notice-info mb-3">{notice}</p>}
      <p className="text-base text-ink-soft">
        <span className="state state-warn">Nicht eingerichtet</span>
        <span className="ml-2">Sie melden sich nur mit dem Passwort an. Mit dem zweiten Schritt braucht es zusätzlich einen Code von Ihrem Telefon.</span>
      </p>
      {step === "password" ? (
        <div className="mt-4 max-w-sm">
          <PasswordStep
            run={startTwoFactorAction}
            submitLabel="Weiter zum QR-Code"
            pendingLabel="Wird vorbereitet …"
            onCancel={() => setStep("idle")}
            onData={(data: TwoFactorSetup) => {
              setSetup(data);
              setStep("confirm");
            }}
          />
        </div>
      ) : (
        <button type="button" className="btn btn-primary mt-4" onClick={() => setStep("password")}>
          Zweiten Schritt einrichten
        </button>
      )}
    </div>
  );
}
