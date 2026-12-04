import Link from "next/link";
import { CAMPAIGN_STATUS, COPY_STATE, lookup } from "@/components/ads/labels";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Money, Section, State } from "@/components/ui/page";
import { formatKeyword, GOOGLE_SEARCH_LIMITS, KEYWORD_MATCH_LABEL } from "@/lib/ad-limits";
import { formatMoneyPlain } from "@/lib/money";
import { campaignStatusAction, moveAdGroupAction, moveCampaignAction, removeAdGroupAction, saveAdGroupAction, saveCampaignAction } from "./actions";
import { loadPlan, type PlanCampaign } from "./data";
import { areaHref, Ids, type AreaProps } from "./shared";

// Kampagnenplaner: Kampagnen, Anzeigengruppen, Suchintention, Keywords, Ausschlüsse, Zielseiten.
// Alles hier ist Planung im Panel. „Läuft im Konto“ ist ein Vermerk von Hand.

type Group = PlanCampaign["adGroups"][number];

const STATUS_CHOICES: { value: string; label: string }[] = [
  { value: "PLANNED", label: "geplant" },
  { value: "LIVE", label: "läuft im Konto – von Hand gestartet" },
  { value: "PAUSED", label: "im Konto pausiert" },
  { value: "ENDED", label: "beendet" },
];

function CampaignForm({ orderId, itemId, campaign }: { orderId: string; itemId: string; campaign?: PlanCampaign }) {
  return (
    <ActionForm action={saveCampaignAction} className="space-y-4">
      <Ids orderId={orderId} itemId={itemId} />
      {campaign && <input type="hidden" name="campaignId" value={campaign.id} />}
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <Field label="Name der Kampagne" name="name" required maxLength={120} defaultValue={campaign?.name ?? ""} data-autofocus />
        <SelectField label="Kanal" name="channel" defaultValue={campaign?.channel ?? "Suche"}>
          {["Suche", "Performance Max", "Display", "Shopping", "Video"].map((c) => (
            <option key={c}>{c}</option>
          ))}
        </SelectField>
      </div>
      <Field label="Ziel" name="goal" maxLength={300} defaultValue={campaign?.goal ?? ""} placeholder="z. B. Anfragen für Gartenneuanlagen" />
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <Field label="Regionen" name="regions" maxLength={300} defaultValue={campaign?.regions ?? ""} placeholder="z. B. Münster + 30 km" />
        <Field label="Tagesbudget in €" name="dailyBudget" inputMode="decimal" defaultValue={formatMoneyPlain(campaign?.dailyBudgetCents)} hint="Planwert." />
      </div>
      <TextArea label="Ausschließende Keywords der Kampagne" name="negatives" rows={3} defaultValue={campaign?.negatives.join("\n") ?? ""} hint="Eines je Zeile." />
      <TextArea label="Notizen" name="notes" rows={2} maxLength={2000} defaultValue={campaign?.notes ?? ""} />
      <p className="text-sm text-ink-mute">Die Kampagne entsteht nur im Plan. Im Werbekonto wird nichts angelegt und kein Budget gesetzt.</p>
      <DialogActions>
        <SubmitButton>{campaign ? "Kampagne speichern" : "Kampagne in den Plan aufnehmen"}</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}

function GroupForm({ orderId, campaignId, group }: { orderId: string; campaignId: string; group?: Group }) {
  const K = GOOGLE_SEARCH_LIMITS.keyword;
  return (
    <ActionForm action={saveAdGroupAction} className="space-y-4">
      <Ids orderId={orderId} />
      <input type="hidden" name="campaignId" value={campaignId} />
      {group && <input type="hidden" name="adGroupId" value={group.id} />}
      <Field label="Name der Anzeigengruppe" name="name" required maxLength={120} defaultValue={group?.name ?? ""} data-autofocus />
      <TextArea label="Suchintention" name="intent" rows={2} maxLength={500} defaultValue={group?.intent ?? ""} hint="Was will jemand, der so sucht?" />
      <Field label="Zielseite" name="landingUrl" type="url" maxLength={500} defaultValue={group?.landingUrl ?? ""} placeholder="https://www.beispiel.example/leistung" />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextArea label="Keywords" name="keywords" rows={7} defaultValue={group?.keywords.map(formatKeyword).join("\n") ?? ""} hint={`Eines je Zeile. "wortgruppe", [genau passend], sonst weitgehend passend. Höchstens ${K.maxChars} Zeichen und ${K.maxWords} Wörter.`} />
        <TextArea label="Ausschließende Keywords" name="negatives" rows={7} defaultValue={group?.negatives.join("\n") ?? ""} hint="Eines je Zeile." />
      </div>
      <DialogActions>
        <SubmitButton>{group ? "Anzeigengruppe speichern" : "Anzeigengruppe anlegen"}</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}

function Mover({ action, fields, first, last, what }: { action: typeof moveCampaignAction; fields: Record<string, string>; first: boolean; last: boolean; what: string }) {
  return (
    <>
      <ActionButton action={action} fields={{ ...fields, direction: "up" }} className="btn btn-quiet btn-icon btn-sm" disabled={first} ariaLabel={`${what} nach oben`}>
        <Icon name="chevron-up" size={14} />
      </ActionButton>
      <ActionButton action={action} fields={{ ...fields, direction: "down" }} className="btn btn-quiet btn-icon btn-sm" disabled={last} ariaLabel={`${what} nach unten`}>
        <Icon name="chevron-down" size={14} />
      </ActionButton>
    </>
  );
}

function GroupBlock({ orderId, campaign, group, index, mayEdit }: { orderId: string; campaign: PlanCampaign; group: Group; index: number; mayEdit: boolean }) {
  const archived = campaign.status === "ARCHIVED";
  return (
    <li id={`gruppe-${group.id}`} className="scroll-mt-24 py-4">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <p className="label">Anzeigengruppe</p>
          <h4 className="text-md font-medium [overflow-wrap:anywhere]">{group.name}</h4>
        </div>
        {mayEdit && !archived && (
          <div className="flex items-center gap-0.5">
            <Mover action={moveAdGroupAction} fields={{ orderId, adGroupId: group.id }} first={index === 0} last={index === campaign.adGroups.length - 1} what={`„${group.name}“`} />
            <Dialog trigger={<Icon name="edit" size={14} />} triggerClassName="btn btn-quiet btn-icon btn-sm" triggerLabel={`Anzeigengruppe „${group.name}“ bearbeiten`} title="Anzeigengruppe bearbeiten" wide>
              <GroupForm orderId={orderId} campaignId={campaign.id} group={group} />
            </Dialog>
            <ActionButton action={removeAdGroupAction} fields={{ orderId, adGroupId: group.id }} className="btn btn-quiet btn-icon btn-sm" confirm={`Anzeigengruppe „${group.name}“ mit ${group.adCopies.length} ${group.adCopies.length === 1 ? "Text" : "Texten"} aus dem Plan entfernen?`} ariaLabel={`Anzeigengruppe „${group.name}“ entfernen`}>
              <Icon name="trash" size={14} />
            </ActionButton>
          </div>
        )}
      </div>
      <dl className="mt-2 grid gap-x-8 gap-y-3 md:grid-cols-2">
        <div className="min-w-0">
          <dt className="label">Suchintention</dt>
          <dd className="mt-0.5 text-base text-ink-soft [overflow-wrap:anywhere]">{group.intent || "–"}</dd>
        </div>
        <div className="min-w-0">
          <dt className="label">Zielseite</dt>
          <dd className="mt-0.5 text-base [overflow-wrap:anywhere]">
            {group.landingUrl ? (
              <a href={group.landingUrl} className="link" target="_blank" rel="noreferrer noopener">
                {group.landingUrl.replace(/^https?:\/\//, "")}
              </a>
            ) : (
              <span className="text-amber">fehlt</span>
            )}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="label">Keywords · {group.keywords.length}</dt>
          <dd className="mt-1">
            {group.keywords.length === 0 ? (
              <span className="text-base text-amber">Noch keine Keywords.</span>
            ) : (
              <ul className="flex flex-wrap gap-x-3 gap-y-1 text-base">
                {group.keywords.map((keyword) => (
                  <li key={`${keyword.match}-${keyword.text}`} className="[overflow-wrap:anywhere]" title={KEYWORD_MATCH_LABEL[keyword.match]}>
                    {formatKeyword(keyword)}
                  </li>
                ))}
              </ul>
            )}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="label">Ausschließend · {group.negatives.length}</dt>
          <dd className="mt-1 text-base text-ink-soft [overflow-wrap:anywhere]">{group.negatives.length ? group.negatives.map((n) => `−${n}`).join("  ") : "–"}</dd>
        </div>
      </dl>
      <div className="mt-3 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-base">
        <span className="label">Anzeigenvarianten</span>
        {group.adCopies.length === 0 && <span className="text-amber">noch keine</span>}
        {group.adCopies.map((copy) => (
          <span key={copy.id} className="inline-flex items-baseline gap-1.5">
            <Link href={`${areaHref(orderId, "texte", `&gruppe=${group.id}`)}#text-${copy.id}`} className="link">
              {copy.label}
            </Link>
            <State tone={lookup(COPY_STATE, copy.state).tone}>{lookup(COPY_STATE, copy.state).label}</State>
          </span>
        ))}
        <Link href={areaHref(orderId, "texte", `&gruppe=${group.id}`)} className="link inline-flex items-center gap-1 text-sm">
          Zur Textwerkstatt <Icon name="arrow-right" size={12} />
        </Link>
      </div>
    </li>
  );
}

function CampaignBlock({ orderId, itemId, campaign, index, count, mayEdit }: { orderId: string; itemId: string; campaign: PlanCampaign; index: number; count: number; mayEdit: boolean }) {
  const status = lookup(CAMPAIGN_STATUS, campaign.status);
  const archived = campaign.status === "ARCHIVED";
  return (
    <article id={`kampagne-${campaign.id}`} className="scroll-mt-24 border-t-2 border-ink/80 pt-3">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <p className="label">
            Kampagne · {campaign.channel}
          </p>
          <h3 className="text-lg [overflow-wrap:anywhere]">{campaign.name}</h3>
          <p className="mt-1">
            <State tone={status.tone}>{status.label}</State>
          </p>
        </div>
        {mayEdit && (
          <div className="flex flex-wrap items-center gap-1">
            {!archived && <Mover action={moveCampaignAction} fields={{ orderId, campaignId: campaign.id }} first={index === 0} last={index === count - 1} what={`Kampagne „${campaign.name}“`} />}
            {!archived && (
              <Dialog trigger="Bearbeiten" triggerClassName="btn btn-quiet btn-sm" triggerLabel={`Kampagne „${campaign.name}“ bearbeiten`} title="Kampagne bearbeiten">
                <CampaignForm orderId={orderId} itemId={itemId} campaign={campaign} />
              </Dialog>
            )}
            {!archived && (
              <Dialog trigger="Stand vermerken" triggerClassName="btn btn-quiet btn-sm" triggerLabel={`Stand der Kampagne „${campaign.name}“ vermerken`} title="Stand im Plan vermerken" description="Gestartet, pausiert und beendet wird von Hand im Werbekonto. Hier halten Sie nur fest, was dort gilt.">
                <ActionForm action={campaignStatusAction} className="space-y-4">
                  <Ids orderId={orderId} />
                  <input type="hidden" name="campaignId" value={campaign.id} />
                  <SelectField label="Stand" name="status" defaultValue={campaign.status} data-autofocus>
                    {STATUS_CHOICES.map((choice) => (
                      <option key={choice.value} value={choice.value}>
                        {choice.label}
                      </option>
                    ))}
                  </SelectField>
                  <DialogActions>
                    <SubmitButton>Stand vermerken</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
            <ActionButton action={campaignStatusAction} fields={{ orderId, campaignId: campaign.id, status: archived ? "PLANNED" : "ARCHIVED" }} className="btn btn-quiet btn-sm" confirm={archived ? undefined : `Kampagne „${campaign.name}“ archivieren? Sie bleibt mit allen Texten erhalten und lässt sich zurückholen.`}>
              {archived ? "Zurück in den Plan" : "Archivieren"}
            </ActionButton>
          </div>
        )}
      </div>
      <dl className="mt-3 grid gap-x-8 gap-y-2 text-base sm:grid-cols-2 lg:grid-cols-4">
        <div className="min-w-0">
          <dt className="label">Ziel</dt>
          <dd className="mt-0.5 [overflow-wrap:anywhere]">{campaign.goal || "–"}</dd>
        </div>
        <div className="min-w-0">
          <dt className="label">Regionen</dt>
          <dd className="mt-0.5 [overflow-wrap:anywhere]">{campaign.regions || "–"}</dd>
        </div>
        <div className="min-w-0">
          <dt className="label">Tagesbudget (Plan)</dt>
          <dd className="mt-0.5">
            <Money cents={campaign.dailyBudgetCents} />
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="label">Ausschließend · {campaign.negatives.length}</dt>
          <dd className="mt-0.5 text-ink-soft [overflow-wrap:anywhere]">{campaign.negatives.length ? campaign.negatives.map((n) => `−${n}`).join("  ") : "–"}</dd>
        </div>
        {campaign.notes && (
          <div className="min-w-0 sm:col-span-2 lg:col-span-4">
            <dt className="label">Notizen</dt>
            <dd className="mt-0.5 whitespace-pre-line text-ink-soft [overflow-wrap:anywhere]">{campaign.notes}</dd>
          </div>
        )}
      </dl>
      {!archived && (
        <>
          <ul className="mt-3 divide-y divide-line border-t border-line">
            {campaign.adGroups.map((group, groupIndex) => (
              <GroupBlock key={group.id} orderId={orderId} campaign={campaign} group={group} index={groupIndex} mayEdit={mayEdit} />
            ))}
          </ul>
          {campaign.adGroups.length === 0 && <p className="border-t border-line py-3 text-base text-ink-mute">Noch keine Anzeigengruppe. Eine Gruppe bündelt Keywords mit derselben Suchintention.</p>}
          {mayEdit && (
            <div className="border-t border-line pt-3">
              <Dialog trigger={<><Icon name="plus" size={12} /> Anzeigengruppe anlegen</>} triggerClassName="btn btn-secondary btn-sm" title={`Anzeigengruppe in „${campaign.name}“`} wide>
                <GroupForm orderId={orderId} campaignId={campaign.id} />
              </Dialog>
            </div>
          )}
        </>
      )}
    </article>
  );
}

export async function PlanArea({ orderId, item, mayEdit }: AreaProps) {
  const campaigns = await loadPlan(item.id);
  const active = campaigns.filter((c) => c.status !== "ARCHIVED");
  const archived = campaigns.filter((c) => c.status === "ARCHIVED");
  const create = mayEdit ? (
    <Dialog trigger="Kampagne planen" triggerClassName={active.length ? "btn btn-secondary btn-sm" : "btn btn-primary"} title="Kampagne planen">
      <CampaignForm orderId={orderId} itemId={item.id} />
    </Dialog>
  ) : null;

  return (
    <Section title="Kampagnenplan" description="Aufbau, wie er im Werbekonto von Hand angelegt wird. Reihenfolge und Inhalte lassen sich jederzeit ändern." actions={active.length ? create : undefined}>
      {active.length === 0 ? (
        <EmptyState icon="target" title="Noch keine Kampagne geplant" action={create}>
          Beginnen Sie mit einer Kampagne je Ziel. Danach folgen Anzeigengruppen mit Suchintention, Keywords und Zielseite.
        </EmptyState>
      ) : (
        <div className="space-y-10">
          {active.map((campaign, index) => (
            <CampaignBlock key={campaign.id} orderId={orderId} itemId={item.id} campaign={campaign} index={index} count={active.length} mayEdit={mayEdit} />
          ))}
        </div>
      )}
      {archived.length > 0 && (
        <details className="mt-10">
          <summary className="cursor-pointer text-base text-ink-mute hover:text-ink">
            {archived.length} archivierte {archived.length === 1 ? "Kampagne" : "Kampagnen"}
          </summary>
          <div className="mt-4 space-y-8">
            {archived.map((campaign, index) => (
              <CampaignBlock key={campaign.id} orderId={orderId} itemId={item.id} campaign={campaign} index={index} count={archived.length} mayEdit={mayEdit} />
            ))}
          </div>
        </details>
      )}
    </Section>
  );
}
