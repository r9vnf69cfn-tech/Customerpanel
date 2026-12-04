import type { Metadata } from "next";
import Link from "next/link";
import { FileList } from "@/components/portal/file-link";
import { TimingText, pointTiming } from "@/components/portal/points";
import { QueryCard } from "@/components/portal/query-card";
import { PORTAL_ACCESS_STATE, PORTAL_MATERIAL_STATE, accessIdLabel, accessSteps, wordingOf } from "@/components/portal/wording";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, State } from "@/components/ui/page";
import { portalOrderScope } from "@/lib/access";
import { formatDay, today, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { getAgency } from "@/lib/settings";
import { accessInvitedAction, answerQueryAction, materialUnavailableAction } from "../../../actions";
import { getOrder, orderQueries } from "../../../data";
import { DeliverForm } from "./deliver-form";

export const metadata: Metadata = { title: "Material und Zugänge" };

const MATERIAL_ORDER = ["UNSUITABLE", "REPLACEMENT_REQUESTED", "REQUESTED", "RECEIVED", "NOT_AVAILABLE", "CHECKED"];
const ACCESS_ORDER = ["PROBLEM", "REQUESTED", "INVITED", "ACTIVE", "REVOKED"];
const OPEN_MATERIAL = new Set(["REQUESTED", "UNSUITABLE", "REPLACEMENT_REQUESTED"]);

/**
 * Material und Zugänge eines Auftrags aus Sicht des Kunden: jede Anforderung einzeln mit ihrem
 * Stand, Upload vom Smartphone, „Liegt nicht vor“ und – für Zugänge – einer Anleitung zur
 * Einladung. Passwörter werden an keiner Stelle erfragt.
 */
export default async function PortalMaterialPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const order = await getOrder(id);
  const { viewer, rights } = order;
  const scope = portalOrderScope(viewer);
  const visibleFile = { deletedAt: null, OR: [{ uploadedByContactId: viewer.contactId }, { visibility: "CLIENT" as const, publishedAt: { not: null } }] };

  const [materials, grants, queries, contacts, deliverers, agency] = await Promise.all([
    db.materialRequest.findMany({
      where: { orderId: order.id, order: scope },
      orderBy: { sortOrder: "asc" },
      include: {
        files: { where: visibleFile, orderBy: { createdAt: "asc" }, select: { id: true, originalName: true, mimeType: true, sizeBytes: true, createdAt: true, uploaderLabel: true, uploadedByContactId: true } },
        _count: { select: { files: { where: { deletedAt: null } } } },
      },
    }),
    db.accessGrant.findMany({ where: { orderId: order.id, companyId: viewer.companyId, order: scope, status: { not: "NOT_REQUESTED" } }, orderBy: { createdAt: "asc" } }),
    orderQueries(order, { material: true }),
    db.contact.findMany({ where: { companyId: viewer.companyId }, select: { id: true, firstName: true, lastName: true } }),
    db.orderContact.findMany({ where: { orderId: order.id, portalAccess: true, canProvideMaterial: true, contact: { archivedAt: null } }, select: { contactId: true } }),
    getAgency(),
  ]);

  const now = today();
  const nameOf = new Map(contacts.map((c) => [c.id, `${c.firstName} ${c.lastName}`]));
  const mayAct = rights.canProvideMaterial && !viewer.preview;
  const delivererNames = deliverers
    .filter((d) => d.contactId !== viewer.contactId)
    .map((d) => nameOf.get(d.contactId))
    .filter((n): n is string => !!n);
  const sortedMaterials = [...materials].sort((a, b) => MATERIAL_ORDER.indexOf(a.status) - MATERIAL_ORDER.indexOf(b.status) || (a.neededBy?.getTime() ?? Infinity) - (b.neededBy?.getTime() ?? Infinity) || a.sortOrder - b.sortOrder);
  const sortedGrants = [...grants].sort((a, b) => ACCESS_ORDER.indexOf(a.status) - ACCESS_ORDER.indexOf(b.status));
  const openMaterial = materials.filter((m) => OPEN_MATERIAL.has(m.status)).length;
  const openAccess = grants.filter((g) => g.status === "REQUESTED" || g.status === "PROBLEM").length;
  const base = `/portal/auftraege/${order.id}`;

  if (materials.length === 0 && grants.length === 0) {
    return (
      <EmptyState icon="upload" title="Im Moment brauchen wir nichts von Ihnen" action={<Link href={base} className="btn btn-secondary">Zur Auftragsübersicht</Link>}>
        Sobald wir Unterlagen, Bilder oder einen Zugang benötigen, steht es hier – mit dem Termin, bis zu dem wir es brauchen.
      </EmptyState>
    );
  }

  return (
    <div className="max-w-2xl space-y-10">
      <p className="text-ink-soft">
        {openMaterial + openAccess === 0
          ? "Alles Angefragte liegt uns vor. Danke."
          : [openMaterial > 0 ? (openMaterial === 1 ? "1 Material ist noch offen" : `${openMaterial} Materialien sind noch offen`) : null, openAccess > 0 ? (openAccess === 1 ? "1 Zugang ist einzurichten" : `${openAccess} Zugänge sind einzurichten`) : null].filter(Boolean).join(", ") + "."}
        {!rights.canProvideMaterial && (
          <>
            {" "}
            {delivererNames.length > 0 ? `Liefern und einrichten ${delivererNames.length === 1 ? "kann" : "können"} für diesen Auftrag ${delivererNames.join(", ")} – Sie sehen hier den Stand.` : "Sie sehen hier den Stand; liefern können andere Kontakte Ihres Unternehmens."}
          </>
        )}
      </p>

      {sortedMaterials.length > 0 && (
        <section aria-labelledby="material-titel">
          <h2 id="material-titel" className="mb-1 text-lg">
            Material
          </h2>
          <ul className="border-t border-line">
            {sortedMaterials.map((m) => {
              const state = wordingOf(PORTAL_MATERIAL_STATE, m.status);
              const open = OPEN_MATERIAL.has(m.status);
              const timing = open && m.neededBy ? pointTiming({ dueDate: m.neededBy, since: null, kind: "MATERIAL" }, now) : null;
              const responsible = m.responsibleContactId && m.responsibleContactId !== viewer.contactId ? nameOf.get(m.responsibleContactId) : null;
              const related = queries.filter((q) => q.materialRequestId === m.id);
              const hiddenFiles = m._count.files - m.files.length;
              const again = m.status === "UNSUITABLE" || m.status === "REPLACEMENT_REQUESTED";
              return (
                <li key={m.id} id={`material-${m.id}`} className="scroll-mt-4 border-b border-line py-5 data-[hash-target]:-mx-3 data-[hash-target]:rounded-md data-[hash-target]:border-b-transparent data-[hash-target]:bg-cobalt-wash data-[hash-target]:px-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <h3 className="min-w-0 text-md font-semibold [overflow-wrap:anywhere]">
                      {m.title}
                      {!m.required && <span className="ml-2 text-sm font-normal text-ink-mute">freiwillig</span>}
                    </h3>
                    <State tone={state.tone}>{state.label}</State>
                  </div>
                  {m.description && <p className="prose-plain mt-1 text-base text-ink-soft">{m.description}</p>}
                  {(timing || responsible) && (
                    <p className="mt-1.5 text-sm text-ink-mute">
                      <TimingText timing={timing} />
                      {timing && responsible ? " · " : ""}
                      {responsible && <span>Zuständig bei Ihnen: {responsible}</span>}
                    </p>
                  )}

                  {again && m.statusNote && (
                    <div className={`notice mt-3 ${m.status === "UNSUITABLE" ? "notice-bad" : "notice-warn"}`}>
                      <Icon name="alert" className="mt-0.5 flex-none" />
                      <div className="min-w-0">
                        <p className="font-medium">{m.status === "UNSUITABLE" ? "So können wir es leider nicht verwenden" : "Bitte liefern Sie eine neue Fassung"}</p>
                        <p className="prose-plain mt-0.5">{m.statusNote}</p>
                      </div>
                    </div>
                  )}
                  {m.status === "NOT_AVAILABLE" && m.statusNote && <p className="prose-plain mt-2 text-base text-ink-soft">Mitgeteilt: {m.statusNote}</p>}
                  {m.status === "RECEIVED" && m.statusNote && <p className="prose-plain mt-2 text-base text-ink-soft">Hinweis zur Lieferung: {m.statusNote}</p>}

                  {(m.files.length > 0 || hiddenFiles > 0) && (
                    <div className="mt-3">
                      <p className="label mb-1.5">{again ? "Bisher geliefert" : "Geliefert"}</p>
                      <FileList
                        label={`Geliefert: ${m.title}`}
                        preview={viewer.preview}
                        files={m.files.map((f) => ({
                          id: f.id,
                          originalName: f.originalName,
                          mimeType: f.mimeType,
                          sizeBytes: f.sizeBytes,
                          meta: (
                            <>
                              {f.uploadedByContactId === viewer.contactId ? "von Ihnen" : f.uploaderLabel ? `von ${f.uploaderLabel}` : "von uns hinterlegt"} <span className="num">am {formatDay(toDay(f.createdAt))}</span>
                            </>
                          ),
                        }))}
                      />
                      {hiddenFiles > 0 && <p className="mt-1.5 text-sm text-ink-mute">{hiddenFiles === 1 ? "Eine weitere Datei liegt uns vor." : `${hiddenFiles} weitere Dateien liegen uns vor.`}</p>}
                    </div>
                  )}

                  {mayAct && m.status !== "CHECKED" && (
                    <div className="mt-3.5">
                      {open ? (
                        <>
                          <DeliverForm orderId={order.id} materialRequestId={m.id} label={again ? "Neue Fassung hochladen" : "Datei hochladen"} />
                          <div className="mt-1">
                            <Dialog
                              trigger="Liegt nicht vor"
                              triggerClassName="btn btn-quiet -ml-2.5"
                              title={`„${m.title}“ liegt nicht vor`}
                              description="Wenn es dieses Material nicht gibt, planen wir ohne es weiter. Bitte schreiben Sie kurz, warum."
                            >
                              <ActionForm action={materialUnavailableAction} className="space-y-4">
                                <input type="hidden" name="materialRequestId" value={m.id} />
                                <TextArea label="Warum liegt es nicht vor?" name="note" required rows={3} size="lg" maxLength={1000} data-autofocus hint="Zum Beispiel: „Ein Teamfoto gibt es noch nicht, der Fototermin ist im März.“" />
                                <DialogActions>
                                  <SubmitButton pendingLabel="Wird gespeichert …">Als „liegt nicht vor“ melden</SubmitButton>
                                </DialogActions>
                              </ActionForm>
                            </Dialog>
                          </div>
                        </>
                      ) : (
                        <details className="group">
                          <summary className="inline-flex min-h-8 list-none items-center gap-1.5 text-sm text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
                            <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
                            <span className="underline decoration-line-strong underline-offset-4">{m.status === "NOT_AVAILABLE" ? "Doch noch hochladen" : "Weitere Datei nachreichen"}</span>
                          </summary>
                          <div className="mt-2">
                            <DeliverForm orderId={order.id} materialRequestId={m.id} label="Datei hochladen" />
                          </div>
                        </details>
                      )}
                    </div>
                  )}
                  {m.status === "CHECKED" && <p className="mt-2.5 text-sm text-ink-mute">Geprüft{m.checkedAt ? <span className="num"> am {formatDay(toDay(m.checkedAt))}</span> : null} – hier ist nichts mehr zu tun.</p>}

                  {related.length > 0 && (
                    <div className="mt-3.5 space-y-3">
                      {related.map((q) => (
                        <QueryCard key={q.id} query={{ ...q, context: null }} canAnswer={q.canAnswer} answerAction={answerQueryAction} />
                      ))}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {sortedGrants.length > 0 && (
        <section aria-labelledby="zugaenge-titel">
          <h2 id="zugaenge-titel" className="text-lg">
            Zugänge
          </h2>
          <p className="mb-1 mt-1 flex items-start gap-2 text-base text-ink-soft">
            <Icon name="lock" size={14} className="mt-[3px] flex-none text-ink-mute" />
            <span>Wir fragen nie nach Passwörtern. Sie laden uns in Ihr Konto ein – der Zugriff bleibt in Ihrer Hand und lässt sich jederzeit beenden.</span>
          </p>
          <ul className="border-t border-line">
            {sortedGrants.map((g) => {
              const state = wordingOf(PORTAL_ACCESS_STATE, g.status);
              const todo = g.status === "REQUESTED" || g.status === "PROBLEM";
              const responsible = g.responsibleContactId ? (g.responsibleContactId === viewer.contactId ? "Sie" : (nameOf.get(g.responsibleContactId) ?? null)) : null;
              const idField = accessIdLabel(g.kind);
              const steps = accessSteps(g.kind, agency.email || null);
              return (
                <li key={g.id} id={`zugang-${g.id}`} className="scroll-mt-4 border-b border-line py-5 data-[hash-target]:-mx-3 data-[hash-target]:rounded-md data-[hash-target]:border-b-transparent data-[hash-target]:bg-cobalt-wash data-[hash-target]:px-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <h3 className="min-w-0 text-md font-semibold [overflow-wrap:anywhere]">
                      {g.label}
                      {!g.required && <span className="ml-2 text-sm font-normal text-ink-mute">freiwillig</span>}
                    </h3>
                    <State tone={state.tone}>{state.label}</State>
                  </div>
                  <dl className="mt-1.5 flex flex-wrap gap-x-6 gap-y-1 text-sm">
                    {g.ownerLabel && (
                      <div className="flex min-w-0 gap-1.5">
                        <dt className="flex-none text-ink-mute">Konto gehört</dt>
                        <dd className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">{g.ownerLabel}</dd>
                      </div>
                    )}
                    {responsible && (
                      <div className="flex min-w-0 gap-1.5">
                        <dt className="flex-none text-ink-mute">Zuständig bei Ihnen</dt>
                        <dd className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">{responsible}</dd>
                      </div>
                    )}
                    {g.externalId && idField && (
                      <div className="flex min-w-0 gap-1.5">
                        <dt className="flex-none text-ink-mute">Kennung</dt>
                        <dd className="num min-w-0 whitespace-normal text-ink-soft [overflow-wrap:anywhere]">{g.externalId}</dd>
                      </div>
                    )}
                    {g.lastCheckedAt && (
                      <div className="flex gap-1.5">
                        <dt className="text-ink-mute">Zuletzt geprüft</dt>
                        <dd className="num text-ink-soft">{formatDay(toDay(g.lastCheckedAt))}</dd>
                      </div>
                    )}
                  </dl>

                  {g.status === "PROBLEM" && (
                    <div className="notice notice-bad mt-3">
                      <Icon name="alert" className="mt-0.5 flex-none" />
                      <p className="min-w-0">Der Zugriff funktioniert derzeit nicht. Bitte prüfen Sie, ob unsere Einladung noch besteht, und laden Sie uns sonst erneut ein.</p>
                    </div>
                  )}
                  {g.status === "INVITED" && <p className="mt-2 text-base text-ink-soft">Danke – wir nehmen die Einladung an und prüfen, ob der Zugriff funktioniert.</p>}

                  {todo && (
                    <div className="mt-3">
                      <p className="label mb-1.5">So laden Sie uns ein</p>
                      <ol className="space-y-1.5 text-base text-ink-soft">
                        {steps.map((step, index) => (
                          <li key={index} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-1.5">
                            <span className="num text-ink-mute">{index + 1}.</span>
                            <span className="min-w-0 [overflow-wrap:anywhere]">{step}</span>
                          </li>
                        ))}
                      </ol>
                      {mayAct && (
                        <div className="mt-3.5">
                          <Dialog
                            trigger={
                              <>
                                <Icon name="check" size={14} /> Einladung ist verschickt
                              </>
                            }
                            triggerClassName="btn btn-primary btn-lg w-full sm:w-auto"
                            title={`Einladung verschickt: ${g.label}`}
                            description="Wir nehmen die Einladung an und prüfen den Zugriff. Bitte tragen Sie hier kein Passwort ein."
                          >
                            <ActionForm action={accessInvitedAction} className="space-y-4">
                              <input type="hidden" name="accessGrantId" value={g.id} />
                              {idField && <Field label={`${idField.label} (freiwillig)`} name="externalId" size="lg" maxLength={80} defaultValue={g.externalId ?? ""} placeholder={idField.example} hint="Damit finden wir das richtige Konto schneller." data-autofocus />}
                              <TextArea label="Hinweis für uns (freiwillig)" name="note" rows={3} size="lg" maxLength={500} data-autofocus={idField ? undefined : true} hint="Zum Beispiel, über welche E-Mail-Adresse die Einladung kam." />
                              <DialogActions>
                                <SubmitButton pendingLabel="Wird gespeichert …">Einladung melden</SubmitButton>
                              </DialogActions>
                            </ActionForm>
                          </Dialog>
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {queries.length === 0 && (
        <p className="text-sm text-ink-mute">
          Fragen zum Material? Über „Frage stellen“ in der{" "}
          <Link href={`${base}#rueckfragen`} className="link">
            Auftragsübersicht
          </Link>{" "}
          erreichen Sie uns direkt.
        </p>
      )}
    </div>
  );
}
