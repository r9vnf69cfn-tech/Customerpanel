import { Signet, Wordmark } from "@/components/ui/brand";
import type { DocLine, DocumentData } from "@/server/documents/types";

/**
 * Vorschau eines Belegs als Blatt – aus demselben Inhalt (`DocumentData`), aus dem auch das PDF
 * entsteht. Das Blatt ist weiß und hebt sich damit von jeder Bearbeitungsfläche ab.
 * Bearbeitet wird nie im Blatt, sondern daneben oder in einer eigenen Ansicht.
 */
export function DocumentPreview({ doc, logoUrl, className }: { doc: DocumentData; /** Adresse des Logos zum Stand des Belegs; ohne Angabe Signet und Wortmarke. */ logoUrl?: string | null; className?: string }) {
  const a = doc.agency;
  const headline = [doc.title, doc.number].filter(Boolean).join(" ");
  return (
    <article
      aria-label={`Vorschau: ${headline}`}
      className={`relative overflow-hidden border border-line-strong bg-white px-5 py-7 text-sm text-ink shadow-[0_1px_0_var(--color-line-strong)] sm:px-10 sm:py-10 lg:px-14 lg:py-12 ${className ?? ""}`}
    >
      {doc.watermark && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-[38%] -rotate-[24deg] select-none text-center text-[clamp(3rem,13vw,7rem)] font-bold tracking-widest text-ink/[0.06]">
          {doc.watermark}
        </div>
      )}

      <header className="flex flex-wrap items-start justify-between gap-x-8 gap-y-3">
        {logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={logoUrl} alt={a.name} className="block h-9 w-auto max-w-[12rem] object-contain object-left" />
        ) : (
          <span className="inline-flex items-center gap-2">
            {a.showSignet && <Signet size={22} />}
            <Wordmark name={a.name} className="text-lg" />
          </span>
        )}
        <p className="text-xs leading-relaxed text-ink-mute sm:text-right">
          {[a.legalName || a.name, a.street, `${a.zip} ${a.city}`.trim(), a.phone, a.email].filter(Boolean).map((line, i) => (
            <span key={i} className="block [overflow-wrap:anywhere]">
              {line}
            </span>
          ))}
        </p>
      </header>

      <div className="mt-8 grid gap-x-10 gap-y-5 sm:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0">
          <p className="mb-1.5 border-b border-line pb-1 text-[0.6875rem] text-ink-mute [overflow-wrap:anywhere]">
            {[a.legalName || a.name, a.street, `${a.zip} ${a.city}`.trim()].filter((v) => v.trim()).join(" · ")}
          </p>
          {doc.recipientLines.map((line, i) => (
            <p key={i} className={`[overflow-wrap:anywhere] ${i === 0 ? "font-semibold" : ""}`}>
              {line}
            </p>
          ))}
        </div>
        <dl className="grid grid-cols-[auto_auto] content-start gap-x-5 gap-y-0.5 justify-self-start text-xs sm:justify-self-end">
          {doc.meta.map((m, i) => (
            <div key={i} className="contents">
              <dt className="text-ink-mute">{m.label}</dt>
              <dd className="num text-right font-medium [overflow-wrap:anywhere]">{m.value}</dd>
            </div>
          ))}
        </dl>
      </div>

      <h2 className="mt-9 text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">{headline}</h2>
      {doc.subject && <p className="mt-1 text-base text-ink-soft [overflow-wrap:anywhere]">{doc.subject}</p>}

      {doc.salutation && <p className="mt-6">{doc.salutation}</p>}
      {doc.intro && <p className="prose-plain mt-2 max-w-[46rem] leading-relaxed">{doc.intro}</p>}

      {doc.sections.map((section, si) => (
        <section key={si} className="mt-7">
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-1 border-b border-ink pb-1.5">
            <h3 className="label">{section.heading ?? "Leistungen"}</h3>
            {section.hint && <p className="max-w-[26rem] text-xs text-ink-mute sm:text-right">{section.hint}</p>}
          </div>
          <div className="hidden grid-cols-[2.5rem_minmax(0,1fr)_6.5rem_7rem_7.5rem] gap-x-4 border-b border-line py-1.5 sm:grid">
            <span className="label">Pos.</span>
            <span className="label">Leistung</span>
            <span className="label text-right">Menge</span>
            <span className="label text-right">Einzelpreis</span>
            <span className="label text-right">Netto</span>
          </div>
          {section.lines.map((line, li) => (
            <PreviewLine key={li} line={line} />
          ))}
        </section>
      ))}

      {doc.totals.map((block, bi) => (
        <div key={bi} className="mt-5 flex justify-end">
          <div className="w-full sm:w-[21rem]">
            {block.heading && <p className="label mb-1">{block.heading}</p>}
            {block.rows.map((row, ri) => (
              <p key={ri} className={`flex items-baseline justify-between gap-4 py-1 ${row.strong ? "mt-1 border-t border-ink pt-2 text-base font-bold" : ""} ${row.muted ? "text-ink-mute" : ""}`}>
                <span className="min-w-0 [overflow-wrap:anywhere]">{row.label}</span>
                <span className="num flex-none whitespace-nowrap font-medium">{row.value}</span>
              </p>
            ))}
          </div>
        </div>
      ))}

      {doc.tables.map((table, ti) => (
        <section key={ti} className="mt-7">
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-1 border-b border-ink pb-1.5">
            <h3 className="label">{table.heading}</h3>
            {table.hint && <p className="max-w-[26rem] text-xs text-ink-mute sm:text-right">{table.hint}</p>}
          </div>
          {table.rows.map((row, ri) => (
            <div key={ri} className="flex items-baseline justify-between gap-5 border-b border-line py-2">
              <div className="min-w-0">
                <p className="font-medium [overflow-wrap:anywhere]">{row.label}</p>
                {row.detail && <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">{row.detail}</p>}
              </div>
              <p className="num max-w-[45%] text-right font-medium [overflow-wrap:anywhere]">{row.value}</p>
            </div>
          ))}
        </section>
      ))}

      {doc.notes.length > 0 && (
        <div className="mt-5 space-y-1 text-xs text-ink-soft">
          {doc.notes.map((n, i) => (
            <p key={i} className="[overflow-wrap:anywhere]">
              {n}
            </p>
          ))}
        </div>
      )}

      {doc.payment && (
        <section className="mt-7 border border-line bg-sheet px-4 py-3.5">
          <h3 className="font-semibold">{doc.payment.headline}</h3>
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-0.5 text-xs">
            {doc.payment.rows.map((row, i) => (
              <div key={i} className="contents">
                <dt className="text-ink-mute">{row.label}</dt>
                <dd className="num whitespace-normal font-medium [overflow-wrap:anywhere]">{row.value}</dd>
              </div>
            ))}
          </dl>
          {doc.payment.epc && <p className="mt-2 text-xs text-ink-mute">Das PDF enthält zusätzlich einen Überweisungscode für die Banking-App.</p>}
        </section>
      )}

      {doc.outro && <p className="prose-plain mt-6 max-w-[46rem] leading-relaxed">{doc.outro}</p>}
      {doc.closing && <p className="prose-plain mt-5 leading-relaxed">{doc.closing}</p>}

      {/* Jede Angabe steht in einer eigenen Zeile – so bricht nichts mit einem Trennpunkt am Zeilenanfang um. */}
      <footer className="mt-10 grid gap-x-6 gap-y-2 border-t border-line pt-3 text-[0.6875rem] leading-relaxed text-ink-mute sm:grid-cols-4">
        <FooterCell lines={[a.legalName || a.name, a.street, `${a.zip} ${a.city}`.trim()]} />
        <FooterCell lines={[a.phone, a.email, a.website]} />
        <FooterCell lines={[a.bankName, a.iban ? `IBAN ${a.iban}` : "", a.bic ? `BIC ${a.bic}` : ""]} numeric />
        <FooterCell
          lines={[
            a.registerCourt || a.registerNumber ? `${a.registerCourt} ${a.registerNumber}`.trim() : "",
            a.vatId ? `USt-IdNr. ${a.vatId}` : a.taxNumber ? `Steuernr. ${a.taxNumber}` : "",
            a.managingDirectors ? `Geschäftsführung: ${a.managingDirectors}` : "",
            a.footerNote,
          ]}
        />
      </footer>
    </article>
  );
}

function FooterCell({ lines, numeric }: { lines: (string | null | undefined)[]; numeric?: boolean }) {
  const shown = lines.filter((line): line is string => !!line && !!line.trim());
  if (!shown.length) return <div />;
  return (
    <p className={numeric ? "num whitespace-normal [overflow-wrap:anywhere]" : "[overflow-wrap:anywhere]"}>
      {shown.map((line) => (
        <span key={line} className="block">
          {line}
        </span>
      ))}
    </p>
  );
}

function PreviewLine({ line }: { line: DocLine }) {
  const deduction = line.kind === "DEDUCTION";
  const quantity = line.quantity ? `${line.quantity} ${line.unit}`.trim() : "";
  return (
    <div className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 border-b border-line py-2.5 sm:grid-cols-[2.5rem_minmax(0,1fr)_6.5rem_7rem_7.5rem] ${line.muted ? "text-ink-mute" : ""}`}>
      <span className="num hidden text-ink-mute sm:block">{line.pos}</span>
      <div className="min-w-0">
        {line.tag && <p className={`label ${line.muted ? "" : "text-cobalt"}`}>{line.tag}</p>}
        <p className={`[overflow-wrap:anywhere] ${deduction ? "" : "font-semibold"}`}>
          <span className="num mr-1.5 font-normal text-ink-mute sm:hidden">{line.pos}</span>
          {line.title}
        </p>
        {line.description && <p className={`prose-plain mt-0.5 text-xs leading-relaxed ${line.muted ? "" : "text-ink-soft"}`}>{line.description}</p>}
        {line.note && <p className="mt-0.5 text-xs text-ink-mute [overflow-wrap:anywhere]">{line.note}</p>}
        {(quantity || line.unitPrice) && (
          <p className="num mt-1 text-xs text-ink-mute sm:hidden">
            {[quantity, line.unitPrice ? `je ${line.unitPrice}` : "", line.discount ? `− ${line.discount} Rabatt` : ""].filter(Boolean).join(" · ")}
          </p>
        )}
      </div>
      <span className="num hidden text-right sm:block">{quantity}</span>
      <div className="num hidden text-right sm:block">
        <p>{line.unitPrice}</p>
        {line.discount && <p className="text-xs text-ink-mute">− {line.discount} Rabatt</p>}
      </div>
      <div className="num text-right">
        <p className="whitespace-nowrap font-medium">{line.net}</p>
        {line.taxRate && <p className="text-xs text-ink-mute">{line.taxRate}</p>}
      </div>
    </div>
  );
}
