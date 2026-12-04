"use client";

import { useState, type FormEvent } from "react";
import { Spinner } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { authClient } from "@/lib/auth-client";

interface DemoAccount {
  email: string;
  name: string;
  role: string;
  detail: string;
}

const DEMO_PASSWORD = "ShieldDemo!2026";

function describe(code: string | undefined, fallback: string): string {
  switch (code) {
    case "INVALID_EMAIL_OR_PASSWORD":
    case "INVALID_EMAIL":
    case "INVALID_PASSWORD":
      return "E-Mail-Adresse oder Passwort stimmen nicht.";
    case "INVALID_TWO_FACTOR_COOKIE":
      return "Die Anmeldung ist abgelaufen. Bitte beginnen Sie erneut.";
    case "INVALID_CODE":
    case "INVALID_TWO_FACTOR_AUTHENTICATION":
      return "Der Code ist nicht korrekt oder abgelaufen.";
    case "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE":
      return "Zu viele Fehlversuche. Bitte warten Sie einen Moment.";
    default:
      return fallback;
  }
}

export function LoginForm({ demoAccounts }: { demoAccounts: DemoAccount[] }) {
  const [step, setStep] = useState<"password" | "code">("password");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [useBackup, setUseBackup] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn(event: FormEvent) {
    event.preventDefault();
    if (!email.trim() || !password) {
      setError("Bitte E-Mail-Adresse und Passwort eingeben.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = await authClient.signIn.email({ email: email.trim(), password });
      if (result.error) {
        setError(describe(result.error.code, "Die Anmeldung ist fehlgeschlagen. Bitte versuchen Sie es erneut."));
      } else if ((result.data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) {
        setStep("code");
      } else {
        // Bewusst als vollständiger Seitenwechsel: Der Rahmen wird mit der neuen Sitzung frisch geladen.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.assign("/");
        return;
      }
    } catch {
      setError("Keine Verbindung zum Server. Bitte prüfen Sie Ihre Verbindung und versuchen Sie es erneut.");
    }
    setPending(false);
  }

  async function verify(event: FormEvent) {
    event.preventDefault();
    if (!code.trim()) {
      setError("Bitte den Code eingeben.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = useBackup
        ? await authClient.twoFactor.verifyBackupCode({ code: code.trim() })
        : await authClient.twoFactor.verifyTotp({ code: code.replace(/\s/g, "") });
      if (result.error) {
        setError(describe(result.error.code, "Der Code konnte nicht geprüft werden."));
      } else {
        // Bewusst als vollständiger Seitenwechsel: Der Rahmen wird mit der neuen Sitzung frisch geladen.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.assign("/");
        return;
      }
    } catch {
      setError("Keine Verbindung zum Server. Bitte versuchen Sie es erneut.");
    }
    setPending(false);
  }

  if (step === "code") {
    return (
      <form onSubmit={verify} noValidate className="grid gap-4">
        <div>
          <label htmlFor="code" className="mb-1 block text-sm font-medium text-ink-soft">
            {useBackup ? "Wiederherstellungscode" : "Code aus Ihrer Authenticator-App"}
          </label>
          <input
            id="code"
            name="code"
            className="input input-lg num tracking-[0.2em]"
            inputMode={useBackup ? "text" : "numeric"}
            autoComplete="one-time-code"
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "login-error" : undefined}
          />
        </div>
        {error && (
          <p id="login-error" role="alert" className="notice notice-bad">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary btn-lg" disabled={pending}>
          {pending && <Spinner />} Code prüfen
        </button>
        <div className="flex justify-between text-sm">
          <button type="button" className="link" onClick={() => { setUseBackup(!useBackup); setCode(""); setError(null); }}>
            {useBackup ? "Code aus der App verwenden" : "Wiederherstellungscode verwenden"}
          </button>
          <button type="button" className="link" onClick={() => { setStep("password"); setCode(""); setError(null); }}>
            Zurück
          </button>
        </div>
      </form>
    );
  }

  return (
    <>
      <form onSubmit={signIn} noValidate className="grid gap-4">
        <div>
          <label htmlFor="email" className="mb-1 block text-sm font-medium text-ink-soft">
            E-Mail-Adresse
          </label>
          <input
            id="email"
            name="email"
            type="email"
            className="input input-lg"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "login-error" : undefined}
          />
        </div>
        <div>
          <label htmlFor="password" className="mb-1 block text-sm font-medium text-ink-soft">
            Passwort
          </label>
          <input
            id="password"
            name="password"
            type="password"
            className="input input-lg"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-invalid={error ? true : undefined}
          />
        </div>
        {error && (
          <p id="login-error" role="alert" className="notice notice-bad">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary btn-lg" disabled={pending}>
          {pending && <Spinner />} Anmelden
        </button>
      </form>

      {demoAccounts.length > 0 && (
        <section className="mt-9" aria-labelledby="demo-title">
          <div className="flex items-baseline justify-between border-b border-line-strong pb-1.5">
            <h2 id="demo-title" className="label">
              Demozugänge · Testbetrieb
            </h2>
            <span className="num text-xs text-ink-mute">Passwort: {DEMO_PASSWORD}</span>
          </div>
          <ul>
            {demoAccounts.map((account) => (
              <li key={account.email} className="border-b border-line">
                <button
                  type="button"
                  className="group flex w-full items-center justify-between gap-3 py-2 text-left"
                  onClick={() => {
                    setEmail(account.email);
                    setPassword(DEMO_PASSWORD);
                    setError(null);
                  }}
                >
                  <span className="min-w-0">
                    <span className="block truncate text-base font-medium">{account.name}</span>
                    <span className="block truncate text-xs text-ink-mute">
                      {account.role}
                      {account.detail ? ` · ${account.detail}` : ""}
                    </span>
                  </span>
                  <span className="flex flex-none items-center gap-1 text-xs text-ink-mute group-hover:text-cobalt">
                    Übernehmen <Icon name="arrow-right" size={12} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
