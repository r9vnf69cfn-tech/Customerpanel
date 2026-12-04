import type { Metadata } from "next";
import Link from "next/link";
import { forbidden } from "next/navigation";
import type { ReactNode } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Explain, Money, Section, State } from "@/components/ui/page";
import { addDays, formatDay, isoDay, relativeDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { HANDOVER_KINDS, closingReview, handoverSuggestions, parseClosingNotes, usedTemplates } from "@/server/order-admin";
import { loadOrderFile } from "../data";
import { addHandoverAction, addSuggestedAction, cancelOrderAction, completeOrderAction, planFollowUpAction, publishHandoverAction, removeHandoverAction, saveNotesAction, toggleHandoverAction } from "./actions";

export const metadata: Metadata = { title: "Abschluss" };

// Abschluss eines Auftrags: erst prüfen, was offen ist, dann übergeben, zurückblicken und
// bewusst abschließen. Nichts hier stellt eine Rechnung aus oder verschickt etwas ungefragt.

type Tone = "ok" | "warn" | "bad" | "info";
interface CheckRow {
  key: string;
  tone: Tone;
  state: string;
  text: ReactNode;
  href?: string;
  link?: string;
}

const KIND_PLURAL: Record<string, string> = { Datei: "Dateien", Anleitung: "Anleitungen", Zugang: "Zugänge", Zuständigkeit: "Zuständigkeiten", Wartung: "Wartung" };

export default async function OrderClosingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { order, perms, today } = await loadOrderFile(id);
  // Rückblick und Rückmeldungen sind nichts für freie Mitarbeitende ohne weitere Rechte.
  if (!perms.manage && !perms.tasks && !perms.finance) forbidden();

  const base = `/auftraege/${order.id}`;
  const open = order.status === "PREPARING" || order.status === "ACTIVE" || order.status === "PAUSED";
  const mayManage = perms.manage;

  const [review, approvals, changes, draftInvoices, handover, suggestions, files, templates, followUp, feedbackMails, rule, cancelNote] = await Promise.all([
    closingReview(db, id),
    db.approvalRequest.findMany({ where: { orderId: id, status: "OPEN" }, select: { title: true } }),
    db.changeRequest.findMany({ where: { orderId: id, status: { in: ["DRAFT", "OFFERED"] } }, select: { number: true } }),
    db.invoice.count({ where: { orderId: id, status: "DRAFT" } }),
    db.handoverItem.findMany({ where: { orderId: id }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] }),
    handoverSuggestions(db, id),
    mayManage ? db.fileAsset.findMany({ where: { orderId: id, deletedAt: null }, orderBy: { createdAt: "desc" }, take: 150, select: { id: true, originalName: true, visibility: true, publishedAt: true } }) : [],
    usedTemplates(db, id),
    db.activity.findFirst({ where: { orderId: id, type: "COMMITMENT", title: { startsWith: "Folgeauftrag ansprechen" } }, orderBy: [{ doneAt: { sort: "asc", nulls: "first" } }, { createdAt: "desc" }], select: { id: true, dueDate: true, doneAt: true, body: true, ownerUserId: true } }),
    db.outboxMessage.findMany({ where: { dedupeKey: { startsWith: `order.feedback:${id}:` } }, orderBy: { createdAt: "asc" }, select: { id: true, toName: true, toEmail: true, status: true, mode: true, sentAt: true } }),
    db.automationRule.findUnique({ where: { key: "project_finished" }, select: { name: true, enabled: true } }),
    order.status === "CANCELLED" ? db.activity.findFirst({ where: { orderId: id, type: "STATUS", title: "Auftrag storniert" }, orderBy: { createdAt: "desc" }, select: { body: true, authorLabel: true } }) : null,
  ]);
  const owner = followUp?.ownerUserId ? await db.user.findUnique({ where: { id: followUp.ownerUserId }, select: { name: true } }) : null;
  const handoverFiles = handover.some((h) => h.fileId)
    ? await db.fileAsset.findMany({ where: { id: { in: handover.map((h) => h.fileId).filter((f): f is string => !!f) } }, select: { id: true, originalName: true, visibility: true, publishedAt: true, deletedAt: true } })
    : [];

  const notes = parseClosingNotes(order.closingNotes);
  const toAccept = order.items.filter((i) => i.billing === "ONE_TIME" && i.costKind === "FEE" && i.status !== "ACCEPTED" && i.status !== "CANCELLED");
  const handoverOpen = handover.filter((h) => !h.done).length;
  const publishable = handover.filter((h) => h.done && !h.publishedAt).length;
  const missingSuggestions = suggestions.filter((s) => !handover.some((h) => h.title === s.title.trim()));
  const ruleActive = !!rule?.enabled;

  const rows: CheckRow[] = [
    review.openTasks > 0
      ? { key: "tasks", tone: "warn", state: "offen", text: `${plural(review.openTasks, "Aufgabe ist", "Aufgaben sind")} offen. Sie bleiben nach dem Abschluss sichtbar, erledigt werden sie dadurch nicht.`, href: `${base}/aufgaben`, link: "Aufgaben ansehen" }
      : { key: "tasks", tone: "ok", state: "erledigt", text: "Alle Aufgaben sind erledigt." },
    approvals.length > 0
      ? { key: "approvals", tone: "bad", state: "verhindert den Abschluss", text: `${plural(approvals.length, "Freigabe wartet", "Freigaben warten")} auf den Kunden: ${approvals.map((a) => a.title).join(", ")}.`, href: `${base}/freigaben`, link: "Freigaben ansehen" }
      : { key: "approvals", tone: "ok", state: "erledigt", text: "Keine Freigabe ist offen." },
    changes.length > 0
      ? { key: "changes", tone: "bad", state: "verhindert den Abschluss", text: `${changes.length === 1 ? "Ein Nachtrag ist" : `${changes.length} Nachträge sind`} nicht entschieden: ${changes.map((c) => c.number).join(", ")}.`, href: `${base}/umfang#nachtraege`, link: "Nachträge ansehen" }
      : { key: "changes", tone: "ok", state: "erledigt", text: "Kein Nachtrag wartet auf eine Entscheidung." },
    ...(review.runningContracts.length > 0
      ? [{ key: "contracts", tone: "bad" as Tone, state: "verhindert den Abschluss", text: `Laufende Betreuung: ${review.runningContracts.map((c) => `${c.title} (${c.number})`).join(", ")}. Der Auftrag bleibt offen, bis der Vertrag endet – Projektleistungen können Sie einzeln abnehmen.`, href: `${base}/umfang`, link: "Leistungen einzeln abnehmen" }]
      : []),
    toAccept.length > 0
      ? { key: "items", tone: "info", state: "mit dem Abschluss", text: `${plural(toAccept.length, "Leistung wird", "Leistungen werden")} mit dem Abschluss abgenommen: ${toAccept.map((i) => i.title).join(", ")}.`, href: `${base}/umfang`, link: "Umfang ansehen" }
      : { key: "items", tone: "ok", state: "erledigt", text: "Alle Projektleistungen sind abgenommen." },
    review.unbilledCents > 0 || draftInvoices > 0 || review.openInvoiceCents > 0
      ? {
          key: "billing",
          tone: "warn",
          state: "offen",
          text: perms.finance ? (
            <>
              {review.unbilledCents > 0 && (
                <>
                  Noch nicht abgerechnet: <Money cents={review.unbilledCents} /> netto – wird mit dem Abschluss abrechenbar.{" "}
                </>
              )}
              {draftInvoices > 0 && <>{plural(draftInvoices, "Rechnungsentwurf ist", "Rechnungsentwürfe sind")} nicht ausgestellt. </>}
              {review.openInvoiceCents > 0 && (
                <>
                  Offene Rechnungen: <Money cents={review.openInvoiceCents} /> brutto.
                </>
              )}
            </>
          ) : (
            "Zu diesem Auftrag ist noch nicht alles abgerechnet oder bezahlt."
          ),
          href: perms.finance ? `${base}/finanzen` : undefined,
          link: "Finanzen ansehen",
        }
      : { key: "billing", tone: "ok", state: "erledigt", text: "Alles ist abgerechnet und bezahlt." },
    handover.length === 0
      ? { key: "handover", tone: "warn", state: "offen", text: "Es ist noch keine Übergabe zusammengestellt.", href: "#uebergabe", link: "Zur Übergabe" }
      : handoverOpen > 0
        ? { key: "handover", tone: "warn", state: "offen", text: `${plural(handoverOpen, "Punkt", "Punkte")} der Übergabe ${handoverOpen === 1 ? "ist" : "sind"} offen.`, href: "#uebergabe", link: "Zur Übergabe" }
        : publishable > 0
          ? { key: "handover", tone: "info", state: "noch mitteilen", text: `Die Übergabe ist vollständig; ${plural(publishable, "Punkt wurde", "Punkte wurden")} dem Kunden noch nicht mitgeteilt.`, href: "#uebergabe", link: "Zur Übergabe" }
          : { key: "handover", tone: "ok", state: "erledigt", text: "Die Übergabe ist vollständig und dem Kunden mitgeteilt." },
    ...(review.activeAccess > 0
      ? [{ key: "access", tone: "warn" as Tone, state: "prüfen", text: `${plural(review.activeAccess, "Zugang ist", "Zugänge sind")} aktiv. Klären Sie, was bestehen bleibt und was entzogen wird.`, href: perms.customers ? `/kunden/${order.companyId}/zugaenge` : undefined, link: "Zugänge des Kunden" }]
      : []),
    notes.customerFeedback
      ? { key: "feedback", tone: "ok", state: "festgehalten", text: "Die Rückmeldung des Kunden ist festgehalten." }
      : { key: "feedback", tone: "info", state: "fehlt", text: "Noch keine Rückmeldung des Kunden festgehalten.", href: "#rueckblick", link: "Zum Rückblick" },
    followUp && !followUp.doneAt
      ? { key: "followup", tone: "ok", state: "geplant", text: `Wiedervorlage für einen Folgeauftrag am ${formatDay(followUp.dueDate)}.` }
      : { key: "followup", tone: "info", state: "fehlt", text: ruleActive && open ? `Keine Wiedervorlage geplant. Beim Abschluss legt die Regel „${rule?.name}“ eine an.` : "Keine Wiedervorlage für einen Folgeauftrag geplant.", href: "#folgeauftrag", link: "Wiedervorlage planen" },
  ];

  const consequences = [
    toAccept.length > 0 ? `${plural(toAccept.length, "Leistung gilt", "Leistungen gelten")} als abgenommen, freigegebene Ergebnisse als übergeben.` : null,
    "Positionen, die bei Abschluss fällig werden, sind danach abrechenbar. Eine Rechnung entsteht erst, wenn sie jemand ausstellt.",
    "Der Kunde sieht im Portal „Projekt abgeschlossen“; seine Dateien bleiben dort verfügbar.",
    ruleActive ? `Die Regel „${rule?.name}“ legt Aufgaben für die Übergabe an, bittet die Ansprechpartner um eine Rückmeldung und plant eine Wiedervorlage.` : `Die Regel „${rule?.name ?? "Projekt beendet"}“ ist ausgeschaltet: Übergabe, Bitte um Rückmeldung und Wiedervorlage entstehen nicht von selbst.`,
    review.openTasks > 0 ? `${plural(review.openTasks, "offene Aufgabe bleibt", "offene Aufgaben bleiben")} bestehen.` : null,
  ].filter((c): c is string => !!c);

  return (
    <>
      <p className="mb-5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Link href={base} className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={13} /> Übersicht
        </Link>
        <span className="label">Abschluss und Übergabe</span>
      </p>
    <div className="grid gap-x-10 gap-y-12 xl:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="min-w-0 space-y-12">
        {order.status === "COMPLETED" && (
          <p className="notice notice-ok">
            Abgeschlossen am {formatDay(order.completedAt)}.{notes.summary ? ` ${notes.summary}` : ""} Übergabe, Rückblick und Wiedervorlage können Sie weiter ergänzen.
          </p>
        )}
        {order.status === "CANCELLED" && (
          <p className="notice notice-bad">
            Storniert am {formatDay(order.completedAt)}
            {cancelNote?.authorLabel ? ` von ${cancelNote.authorLabel}` : ""}.{cancelNote?.body ? ` Grund: ${cancelNote.body}` : ""}
          </p>
        )}

        <Section title="Abschlussprüfung" description={open ? "Was vor dem Abschluss noch offen ist – und was der Abschluss selbst erledigt." : undefined}>
          <ul className="border-y border-line">
            {rows.map((r) => (
              <li key={r.key} className="grid gap-x-4 gap-y-1 border-b border-line py-2.5 last:border-b-0 sm:grid-cols-[11rem_minmax(0,1fr)_auto] sm:items-baseline">
                <State tone={r.tone}>{r.state}</State>
                <p className="min-w-0 text-base text-ink [overflow-wrap:anywhere]">{r.text}</p>
                {r.href ? (
                  <Link href={r.href} className="link text-sm sm:text-right">
                    {r.link}
                  </Link>
                ) : (
                  <span />
                )}
              </li>
            ))}
          </ul>
        </Section>

        <Section
          id="uebergabe"
          className="scroll-mt-28"
          title="Übergabe an den Kunden"
          description="Was der Kunde nach dem Projekt behält und wissen muss: Dateien, Anleitungen, Zugänge, Zuständigkeiten und die Wartung."
          actions={
            mayManage &&
            order.status !== "CANCELLED" && (
              <div className="flex flex-wrap items-center gap-2">
                {handover.length > 0 && missingSuggestions.length > 0 && (
                  <ActionButton action={addSuggestedAction} fields={{ orderId: order.id }} className="btn btn-quiet btn-sm" title={missingSuggestions.map((s) => s.title).join(" · ")}>
                    {plural(missingSuggestions.length, "Vorschlag", "Vorschläge")} übernehmen
                  </ActionButton>
                )}
                <Dialog trigger={<><Icon name="plus" size={12} /> Punkt hinzufügen</>} triggerClassName="btn btn-secondary btn-sm" title="Punkt zur Übergabe hinzufügen" description="Der Kunde sieht den Punkt erst, wenn er erledigt ist und Sie ihn mitteilen.">
                  <ActionForm action={addHandoverAction} className="space-y-4" resetOnSuccess>
                    <input type="hidden" name="orderId" value={order.id} />
                    <div className="grid gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
                      <SelectField label="Art" name="kind" defaultValue="Datei">
                        {HANDOVER_KINDS.map((k) => (
                          <option key={k} value={k}>
                            {k}
                          </option>
                        ))}
                      </SelectField>
                      <Field label="Was wird übergeben?" name="title" required maxLength={200} data-autofocus />
                    </div>
                    <TextArea label="Einzelheiten" name="description" rows={3} maxLength={1000} hint="Für den Kunden verständlich. Keine Passwörter – Zugänge laufen über Einladungen." />
                    <SelectField label="Datei aus dem Auftrag" name="fileId" defaultValue="" hint="Mitgeteilt werden kann nur eine Datei, die für den Kunden freigegeben ist.">
                      <option value="">Keine Datei</option>
                      {files.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.originalName}
                          {f.visibility === "CLIENT" && f.publishedAt ? "" : " – intern"}
                        </option>
                      ))}
                    </SelectField>
                    <Field label="Adresse" name="url" maxLength={500} placeholder="https://…" hint="Zum Beispiel eine Anleitung, die außerhalb des Portals liegt." />
                    <DialogActions>
                      <SubmitButton pendingLabel="Fügt hinzu …">Zur Übergabe hinzufügen</SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
              </div>
            )
          }
        >
          {handover.length === 0 ? (
            <EmptyState
              icon="archive"
              title="Noch keine Übergabe zusammengestellt"
              action={
                mayManage && order.status !== "CANCELLED" && missingSuggestions.length > 0 ? (
                  <ActionButton action={addSuggestedAction} fields={{ orderId: order.id }} className="btn btn-secondary btn-sm">
                    {plural(missingSuggestions.length, "Vorschlag", "Vorschläge")} übernehmen
                  </ActionButton>
                ) : undefined
              }
            >
              {missingSuggestions.length > 0 ? `Für diesen Auftrag üblich: ${missingSuggestions.map((s) => s.title).join(" · ")}.` : "Fügen Sie hinzu, was der Kunde nach dem Projekt behält."}
            </EmptyState>
          ) : (
            <div className="space-y-6">
              {HANDOVER_KINDS.filter((k) => handover.some((h) => h.kind === k)).map((kind) => (
                <div key={kind}>
                  <h3 className="label mb-1">{KIND_PLURAL[kind] ?? kind}</h3>
                  <ul className="border-y border-line">
                    {handover
                      .filter((h) => h.kind === kind)
                      .map((h) => {
                        const file = handoverFiles.find((f) => f.id === h.fileId);
                        const fileHidden = file ? !!file.deletedAt || file.visibility !== "CLIENT" || !file.publishedAt : false;
                        const box = (
                          <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-xs border ${h.done ? "border-green-line bg-green-wash text-green" : "border-line-input bg-sheet text-transparent"}`} aria-hidden="true">
                            <Icon name="check" size={12} />
                          </span>
                        );
                        return (
                          <li key={h.id} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-b border-line py-3 last:border-b-0 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
                            {mayManage && order.status !== "CANCELLED" ? (
                              <ActionButton action={toggleHandoverAction} fields={{ itemId: h.id, done: h.done ? "false" : "true" }} className="mt-0.5 rounded-xs" ariaLabel={`${h.title}: ${h.done ? "wieder öffnen" : "als erledigt markieren"}`} title={h.done ? "Wieder öffnen" : "Als erledigt markieren"}>
                                {box}
                              </ActionButton>
                            ) : (
                              <span className="mt-0.5">{box}</span>
                            )}
                            <div className="min-w-0">
                              <p className={`text-base [overflow-wrap:anywhere] ${h.done ? "text-ink-soft" : "text-ink"}`}>{h.title}</p>
                              {h.description && <p className="mt-0.5 whitespace-pre-line text-sm text-ink-mute [overflow-wrap:anywhere]">{h.description}</p>}
                              {file && (
                                <p className="mt-1 text-sm text-ink-soft [overflow-wrap:anywhere]">
                                  <Icon name="file" size={12} className="mr-1 inline text-ink-faint" />
                                  {file.originalName}
                                  {fileHidden && (
                                    <>
                                      {" · "}
                                      <Link href={`${base}/dateien`} className="text-amber underline decoration-amber-line underline-offset-2">
                                        noch nicht für den Kunden freigegeben
                                      </Link>
                                    </>
                                  )}
                                </p>
                              )}
                              {h.url && (
                                <p className="mt-1 text-sm [overflow-wrap:anywhere]">
                                  <a href={h.url} target="_blank" rel="noreferrer" className="link">
                                    {h.url.replace(/^https?:\/\//, "")}
                                  </a>
                                </p>
                              )}
                            </div>
                            <div className="col-start-2 flex flex-wrap items-center gap-x-3 gap-y-1 sm:col-start-3 sm:justify-end">
                              {h.publishedAt ? <State tone="ok">mitgeteilt am {formatDay(h.publishedAt)}</State> : h.done ? <State tone="info">erledigt, noch nicht mitgeteilt</State> : <State tone="open">offen</State>}
                              {mayManage && order.status !== "CANCELLED" && !h.publishedAt && (
                                <ActionButton action={removeHandoverAction} fields={{ itemId: h.id }} className="btn btn-quiet btn-sm" confirm={`„${h.title}“ aus der Übergabe entfernen?`} ariaLabel={`${h.title} entfernen`}>
                                  Entfernen
                                </ActionButton>
                              )}
                            </div>
                          </li>
                        );
                      })}
                  </ul>
                </div>
              ))}
              <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                <p className="max-w-prose text-sm text-ink-mute">Erledigte Punkte erscheinen nach dem Mitteilen als ein Eintrag im Projektverlauf des Kundenportals – jeder Punkt genau einmal.</p>
                {mayManage && perms.publish && order.status !== "CANCELLED" && publishable > 0 && (
                  <ActionButton
                    action={publishHandoverAction}
                    fields={{ orderId: order.id }}
                    className="btn btn-secondary"
                    confirm={`${plural(publishable, "erledigter Punkt erscheint", "erledigte Punkte erscheinen")} im Kundenportal. Jetzt mitteilen?`}
                  >
                    <Icon name="send" size={13} /> {plural(publishable, "Punkt", "Punkte")} dem Kunden mitteilen
                  </ActionButton>
                )}
              </div>
            </div>
          )}
        </Section>

        <Section id="rueckblick" className="scroll-mt-28" title="Rückblick" description="Intern. Was Sie hier festhalten, sieht der Kunde nicht.">
          {mayManage ? (
            <ActionForm action={saveNotesAction} className="max-w-3xl space-y-4">
              <input type="hidden" name="orderId" value={order.id} />
              <div className="grid gap-4 md:grid-cols-2">
                <TextArea label="Was lief gut?" name="wentWell" rows={4} maxLength={2000} defaultValue={notes.wentWell ?? ""} />
                <TextArea label="Was machen wir beim nächsten Mal anders?" name="improve" rows={4} maxLength={2000} defaultValue={notes.improve ?? ""} />
              </div>
              <TextArea label="Rückmeldung des Kunden" name="customerFeedback" rows={3} maxLength={2000} defaultValue={notes.customerFeedback ?? ""} hint="So, wie sie bei uns ankam – wörtlich oder sinngemäß." />
              {templates.map((t) => (
                <div key={`${t.templateId}:${t.versionNo}`}>
                  <input type="hidden" name="templateId[]" value={t.templateId} />
                  <TextArea
                    label={`Vorschlag für die Vorlage „${t.templateName}“`}
                    name="templateText[]"
                    rows={3}
                    maxLength={2000}
                    defaultValue={notes.templateNotes?.find((n) => n.templateId === t.templateId)?.text ?? ""}
                    hint={`Angelegt nach Fassung ${t.versionNo} (${t.items.join(", ")}).${t.currentVersionNo && t.currentVersionNo !== t.versionNo ? ` Inzwischen gilt Fassung ${t.currentVersionNo}.` : ""} Was fehlte, was war überflüssig, welche Schätzung lag daneben?`}
                  />
                </div>
              ))}
              <SubmitButton className="btn btn-secondary" pendingLabel="Speichert …">
                Rückblick speichern
              </SubmitButton>
            </ActionForm>
          ) : notes.wentWell || notes.improve || notes.customerFeedback || notes.templateNotes?.length ? (
            <dl className="max-w-3xl space-y-4 text-base">
              {[
                ["Was lief gut?", notes.wentWell],
                ["Beim nächsten Mal anders", notes.improve],
                ["Rückmeldung des Kunden", notes.customerFeedback],
                ...(notes.templateNotes ?? []).map((n) => [`Vorlage „${n.templateName}“, Fassung ${n.versionNo}`, n.text]),
              ]
                .filter(([, text]) => !!text)
                .map(([label, text]) => (
                  <div key={label}>
                    <dt className="label">{label}</dt>
                    <dd className="mt-0.5 whitespace-pre-line text-ink [overflow-wrap:anywhere]">{text}</dd>
                  </div>
                ))}
            </dl>
          ) : (
            <p className="border-y border-line py-6 text-sm text-ink-mute">Zu diesem Auftrag ist noch kein Rückblick festgehalten.</p>
          )}
        </Section>
      </div>

      <aside className="min-w-0 space-y-10 xl:border-l xl:border-line xl:pl-8">
        {open && (
          <Section title="Auftrag abschließen">
            {review.canClose ? (
              <>
                <p className="text-base text-ink-soft">Nichts verhindert den Abschluss. {rows.filter((r) => r.tone === "warn").length > 0 ? "Die offenen Punkte der Prüfung bleiben danach bestehen." : ""}</p>
                {mayManage ? (
                  <div className="mt-4">
                    <Dialog trigger="Auftrag abschließen" triggerClassName="btn btn-primary" title={`Auftrag ${order.number} abschließen`} description="Ein abgeschlossener Auftrag wird nicht wieder geöffnet. Für weitere Arbeit legen Sie einen Folgeauftrag an.">
                      <ul className="mb-5 space-y-1.5 border-y border-line py-3 text-sm text-ink-soft">
                        {consequences.map((c) => (
                          <li key={c} className="flex gap-2">
                            <span className="mt-[0.55em] h-1 w-1 shrink-0 rounded-full bg-ink-faint" aria-hidden="true" />
                            <span>{c}</span>
                          </li>
                        ))}
                      </ul>
                      <ActionForm action={completeOrderAction} className="space-y-4">
                        <input type="hidden" name="orderId" value={order.id} />
                        <input type="hidden" name="version" value={order.lockVersion} />
                        <TextArea label="Abschlussvermerk" name="summary" required rows={3} maxLength={1000} hint="Ein Satz für den Verlauf: Womit endet der Auftrag, was ist übergeben?" defaultValue={notes.summary ?? ""} data-autofocus />
                        <CheckField name="confirm" required label="Ich habe die Abschlussprüfung gesehen und schließe den Auftrag bewusst ab." />
                        <DialogActions>
                          <SubmitButton pendingLabel="Schließt ab …">Auftrag abschließen</SubmitButton>
                        </DialogActions>
                      </ActionForm>
                    </Dialog>
                  </div>
                ) : (
                  <p className="mt-2 text-sm text-ink-mute">Abschließen kann, wer Aufträge verwaltet.</p>
                )}
              </>
            ) : (
              <>
                <p className="text-base text-ink">Der Auftrag kann noch nicht abgeschlossen werden.</p>
                <ul className="mt-2 space-y-2 text-sm text-ink-soft">
                  {review.blocking.map((b) => (
                    <li key={b} className="border-l-2 border-red-line pl-3 [overflow-wrap:anywhere]">
                      {b}
                    </li>
                  ))}
                </ul>
              </>
            )}
            <div className="mt-4">
              <Explain summary="Was beim Abschluss geschieht">
                <ul className="mt-2 space-y-1.5 text-ink-soft">
                  {consequences.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              </Explain>
            </div>
          </Section>
        )}

        <Section id="folgeauftrag" className="scroll-mt-28" title="Folgeauftrag">
          {followUp && !followUp.doneAt ? (
            <div className="text-base">
              <p className="text-ink">
                Wiedervorlage am <span className="num">{formatDay(followUp.dueDate)}</span>
                {followUp.dueDate && <span className="text-ink-mute"> · {relativeDay(followUp.dueDate, today)}</span>}
              </p>
              <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
                {owner ? `${owner.name} · ` : ""}
                {followUp.body}
              </p>
            </div>
          ) : (
            <p className="text-sm text-ink-mute">{followUp?.doneAt ? `Die letzte Wiedervorlage wurde am ${formatDay(followUp.doneAt)} erledigt.` : "Wann sprechen Sie den Kunden auf den nächsten Schritt an – Pflege, Ausbau, neue Kampagne?"}</p>
          )}
          {mayManage && order.status !== "CANCELLED" && (
            <ActionForm action={planFollowUpAction} className="mt-4 space-y-3">
              <input type="hidden" name="orderId" value={order.id} />
              <Field label={followUp && !followUp.doneAt ? "Neuer Termin" : "Wiedervorlage am"} name="dueDate" type="date" required min={isoDay(today)} defaultValue={isoDay(followUp && !followUp.doneAt && followUp.dueDate ? followUp.dueDate : addDays(today, 90))} />
              <TextArea label="Worum geht es?" name="note" rows={2} maxLength={1000} defaultValue={followUp && !followUp.doneAt ? followUp.body : ""} />
              <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="Speichert …">
                {followUp && !followUp.doneAt ? "Wiedervorlage ändern" : "Wiedervorlage anlegen"}
              </SubmitButton>
            </ActionForm>
          )}
        </Section>

        <Section title="Bitte um Rückmeldung">
          {feedbackMails.length > 0 ? (
            <ul className="space-y-1.5 text-sm">
              {feedbackMails.map((m) => (
                <li key={m.id} className="flex flex-wrap justify-between gap-x-3 text-ink-soft">
                  <span className="[overflow-wrap:anywhere]">{m.toName ?? m.toEmail}</span>
                  <span className="text-ink-mute">{m.mode === "TEST" ? "im Testpostfach, nicht versendet" : m.status === "SENT" ? `gesendet am ${formatDay(m.sentAt)}` : m.status === "FAILED" ? "Versand fehlgeschlagen" : "wartet auf Versand"}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-ink-mute">
              {order.status === "CANCELLED"
                ? "Nach einer Stornierung wird nicht um Rückmeldung gebeten."
                : ruleActive
                  ? `Nach dem Abschluss bittet die Regel „${rule?.name}“ die Ansprechpartner mit Portalzugang per E-Mail um eine Rückmeldung.`
                  : "Die Regel für den Projektabschluss ist ausgeschaltet. Bitten Sie den Kunden selbst um eine Rückmeldung und halten Sie sie im Rückblick fest."}
            </p>
          )}
        </Section>

        {open && mayManage && (
          <Section title="Auftrag stornieren">
            <p className="text-sm text-ink-mute">Noch nicht abgerechnete Positionen entfallen, offene Aufgaben und Meilensteine werden abgebrochen. Ausgestellte Rechnungen bleiben bestehen.</p>
            {review.runningContracts.length > 0 || draftInvoices > 0 ? (
              <p className="mt-2 text-sm text-ink-soft">
                Vorher nötig:{" "}
                {[review.runningContracts.length > 0 ? `den laufenden Vertrag ${review.runningContracts.map((c) => c.number).join(", ")} kündigen` : null, draftInvoices > 0 ? `${plural(draftInvoices, "Rechnungsentwurf", "Rechnungsentwürfe")} verwerfen oder ausstellen` : null].filter(Boolean).join(" und ")}
                .
              </p>
            ) : (
              <div className="mt-3">
                <Dialog trigger="Auftrag stornieren" triggerClassName="btn btn-danger btn-sm" title={`Auftrag ${order.number} stornieren`} description="Die Stornierung lässt sich nicht zurücknehmen.">
                  <ActionForm action={cancelOrderAction} className="space-y-4">
                    <input type="hidden" name="orderId" value={order.id} />
                    <TextArea label="Grund der Stornierung" name="reason" required rows={3} maxLength={1000} hint="Steht im Verlauf und im Protokoll." data-autofocus />
                    <CheckField name="confirm" required label={`Ich storniere den Auftrag „${order.title}“ bewusst.`} />
                    <DialogActions>
                      <SubmitButton className="btn btn-danger" pendingLabel="Storniert …">
                        Auftrag stornieren
                      </SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
              </div>
            )}
          </Section>
        )}
      </aside>
    </div>
    </>
  );
}
