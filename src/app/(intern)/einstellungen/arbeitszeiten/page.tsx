import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { PageHeader, Section } from "@/components/ui/page";
import { formatDay, formatDayWeekday, formatInstant, isoDay } from "@/lib/dates";
import { pageParam, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { getAgency, getHolidaySet } from "@/lib/settings";
import { isWorkingDay, WEEKDAY_KEYS, WEEKDAY_LABELS, workWeek } from "@/lib/work-week";
import { nextAllowedSendTime } from "@/server/mail";
import { listHolidays, previewHolidayCopy, sequenceYear } from "@/server/settings";
import { addHolidayAction, copyHolidaysAction, removeHolidayAction, saveQuietHoursAction, saveWorkingHoursAction } from "./actions";

export const metadata: Metadata = { title: "Arbeitszeiten und Feiertage" };

const PATH = "/einstellungen/arbeitszeiten";

export default async function WorkingTimePage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("settings.agency");
  const params = await searchParams;
  const [agency, currentYear, holidaySet] = await Promise.all([getAgency(), sequenceYear(), getHolidaySet()]);
  const requested = pageParam(params, "jahr");
  const year = requested >= 2000 && requested <= 2100 ? requested : currentYear;
  const [holidays, copyRows] = await Promise.all([listHolidays(year), previewHolidayCopy({ fromYear: year, toYear: year + 1 }).catch(() => [])]);
  const days = agency.workingHours.days;
  const week = workWeek(days);
  const quiet = agency.quietHours;
  const mode = quiet.mode === "WORKING_HOURS" ? "WORKING_HOURS" : "CUSTOM";
  const now = new Date();
  const nextSend = nextAllowedSendTime(now, agency, holidaySet);
  const copyNew = copyRows.filter((row) => !row.existing);

  return (
    <div className="max-w-4xl">
      <PageHeader title="Arbeitszeiten und Feiertage" description="Wann die Agentur arbeitet, wann automatische Erinnerungen an Kunden hinausgehen dürfen und welche Tage frei sind. Die Angaben gelten agenturweit und sofort." />

      <Section
        title="Arbeitstage und Arbeitszeiten"
        description={`Die Arbeitswoche hat ${week.days} ${week.days === 1 ? "Arbeitstag" : "Arbeitstage"}. Die Wochenstunden jeder Person verteilen sich gleichmäßig darauf; an arbeitsfreien Tagen und Feiertagen plant die Auslastung keine Zeit ein.`}
        actions={
          hasPermission(user, "capacity.view") ? (
            <Link href="/kalender/auslastung" className="link text-sm">
              Auslastung ansehen
            </Link>
          ) : undefined
        }
      >
        <ActionForm action={saveWorkingHoursAction} key={JSON.stringify(days)}>
          <input type="hidden" name="stand" value={JSON.stringify(days)} />
          <ul className="border-y border-line-strong">
            {WEEKDAY_KEYS.map((key) => {
              const day = days[key];
              return (
                <li key={key} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 border-b border-line py-2 last:border-b-0 sm:grid-cols-[12rem_minmax(0,1fr)]">
                  <label className="flex items-center gap-2.5 font-medium text-ink">
                    <input type="checkbox" name={`${key}On`} defaultChecked={!!day} className="check" />
                    {WEEKDAY_LABELS[key]}
                  </label>
                  <div className="col-span-2 flex flex-wrap items-center gap-2 text-sm text-ink-mute sm:col-span-1">
                    <label className="flex items-center gap-1.5">
                      von
                      <input type="time" name={`${key}From`} defaultValue={day?.from ?? "09:00"} className="input input-sm w-28" aria-label={`${WEEKDAY_LABELS[key]}: Beginn`} />
                    </label>
                    <label className="flex items-center gap-1.5">
                      bis
                      <input type="time" name={`${key}To`} defaultValue={day?.to ?? "17:00"} className="input input-sm w-28" aria-label={`${WEEKDAY_LABELS[key]}: Ende`} />
                    </label>
                    {!day && <span>arbeitsfrei</span>}
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
            <SubmitButton className="btn btn-secondary" pendingLabel="Wird gespeichert …">
              Arbeitszeiten speichern
            </SubmitButton>
            <p className="min-w-0 flex-1 basis-56 text-sm text-ink-mute">Ohne Häkchen ist der Tag arbeitsfrei; die Uhrzeiten daneben gelten dann nicht.</p>
          </div>
        </ActionForm>
      </Section>

      <Section
        title="Versandzeiten für Erinnerungen"
        className="mt-10 border-t border-line-strong pt-5"
        description="Gilt für automatische Erinnerungen an Kunden, etwa zu fehlendem Material, offenen Freigaben und fälligen Rechnungen. Nachrichten, die Sie selbst auslösen, gehen sofort hinaus."
      >
        <ActionForm action={saveQuietHoursAction} key={JSON.stringify(quiet)}>
          <input type="hidden" name="stand" value={JSON.stringify(quiet)} />
          <fieldset className="space-y-3">
            <legend className="sr-only">Wann Erinnerungen gesendet werden</legend>
            <label className="flex items-start gap-2.5">
              <input type="radio" name="mode" value="WORKING_HOURS" defaultChecked={mode === "WORKING_HOURS"} className="check mt-0.5" />
              <span>
                <span className="font-medium text-ink">Nur während der Arbeitszeit senden</span>
                <span className="block text-sm text-ink-mute">Erinnerungen warten bis zum Beginn des nächsten Arbeitstags laut Tabelle oben.</span>
              </span>
            </label>
            <div className="flex items-start gap-2.5">
              <input type="radio" name="mode" value="CUSTOM" defaultChecked={mode === "CUSTOM"} className="check mt-0.5" id="mode-custom" />
              <div className="min-w-0">
                <label htmlFor="mode-custom" className="font-medium text-ink">
                  Eigene Ruhezeit
                </label>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-ink-mute">
                  <label className="flex items-center gap-1.5">
                    kein Versand von
                    <input type="time" name="from" defaultValue={quiet.from} className="input input-sm w-28" aria-label="Ruhezeit: Beginn" />
                  </label>
                  <label className="flex items-center gap-1.5">
                    bis
                    <input type="time" name="to" defaultValue={quiet.to} className="input input-sm w-28" aria-label="Ruhezeit: Ende" />
                  </label>
                </div>
                <label className="mt-2 flex items-center gap-2.5 text-sm text-ink-soft">
                  <input type="checkbox" name="weekends" defaultChecked={quiet.weekends} className="check" />
                  An arbeitsfreien Tagen nicht senden
                </label>
              </div>
            </div>
            <label className="flex items-center gap-2.5 text-ink-soft">
              <input type="checkbox" name="holidays" defaultChecked={quiet.holidays} className="check" />
              An Feiertagen nicht senden
            </label>
          </fieldset>
          <p className="mt-4 border-l-2 border-line-strong pl-3 text-sm text-ink-soft">
            {nextSend ? (
              <>
                Eine Erinnerung, die jetzt fällig wird, ginge am <span className="num font-medium text-ink">{formatInstant(nextSend, agency.timezone)}</span> hinaus.
              </>
            ) : (
              "Eine Erinnerung, die jetzt fällig wird, ginge sofort hinaus."
            )}
          </p>
          <div className="mt-3">
            <SubmitButton className="btn btn-secondary" pendingLabel="Wird gespeichert …">
              Versandzeiten speichern
            </SubmitButton>
          </div>
        </ActionForm>
      </Section>

      <Section
        id="feiertage"
        title={`Feiertage ${year}`}
        className="mt-10 scroll-mt-20 border-t border-line-strong pt-5"
        description="An Feiertagen steht keine Arbeitszeit zur Verfügung; Fristen und wiederkehrende Aufgaben weichen auf den nächsten Arbeitstag aus."
        actions={
          <nav aria-label="Jahr wählen" className="flex items-center gap-1">
            <Link href={`${PATH}?jahr=${year - 1}#feiertage`} className="btn btn-quiet btn-sm" aria-label={`Feiertage ${year - 1}`}>
              <Icon name="chevron-left" size={14} />
              {year - 1}
            </Link>
            <Link href={`${PATH}?jahr=${year + 1}#feiertage`} className="btn btn-quiet btn-sm" aria-label={`Feiertage ${year + 1}`}>
              {year + 1}
              <Icon name="chevron-right" size={14} />
            </Link>
          </nav>
        }
      >
        {holidays.length === 0 ? (
          <p className="border-y border-line py-4 text-sm text-ink-mute">
            Für {year} ist noch kein Feiertag eingetragen. Tragen Sie Feiertage einzeln ein oder übernehmen Sie sie auf der Seite des Vorjahres mit „Nach {year} übernehmen“.
          </p>
        ) : (
          <ul className="border-t border-line-strong">
            {holidays.map((holiday) => (
              <li key={holiday.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 border-b border-line py-1.5 sm:grid-cols-[13rem_minmax(0,1fr)_auto]">
                <p className="num col-span-2 text-sm text-ink-soft sm:col-span-1">{formatDayWeekday(holiday.date)}</p>
                <p className="min-w-0 text-ink [overflow-wrap:anywhere]">
                  {holiday.name}
                  {!isWorkingDay(week, holiday.date) && <span className="ml-2 text-sm text-ink-mute">fällt auf einen arbeitsfreien Tag</span>}
                </p>
                <ActionButton action={removeHolidayAction} fields={{ id: holiday.id }} confirm={`„${holiday.name}“ am ${formatDay(holiday.date)} entfernen? Der Tag zählt danach wieder als Arbeitstag.`} className="btn btn-quiet btn-sm" ariaLabel={`${holiday.name} entfernen`}>
                  Entfernen
                </ActionButton>
              </li>
            ))}
          </ul>
        )}

        <div className="mt-4 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
          <ActionForm action={addHolidayAction} resetOnSuccess className="flex flex-wrap items-end gap-x-3 gap-y-2">
            <Field name="date" label="Datum" type="date" defaultValue={`${year}-01-01`} min={`${year}-01-01`} max={`${year}-12-31`} required size="sm" className="w-40" />
            <Field name="name" label="Bezeichnung" maxLength={80} required size="sm" className="w-56" placeholder="z. B. Betriebsausflug" />
            <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="Wird eingetragen …">
              Feiertag eintragen
            </SubmitButton>
          </ActionForm>
          {holidays.length > 0 && (
            <Dialog
              trigger={`Nach ${year + 1} übernehmen …`}
              triggerClassName="btn btn-quiet btn-sm"
              title={`Feiertage nach ${year + 1} übernehmen`}
              description="Feste Feiertage behalten Tag und Monat. Bewegliche Feiertage wie Ostern und Pfingsten werden für das neue Jahr berechnet."
            >
              <ul className="border-y border-line text-sm">
                {copyRows.map((row) => (
                  <li key={`${isoDay(row.date)}-${row.name}`} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 border-b border-line py-1.5 last:border-b-0">
                    <p className="min-w-0 [overflow-wrap:anywhere]">
                      <span className="num text-ink-soft">{formatDayWeekday(row.date)}</span> · <span className="text-ink">{row.name}</span>
                    </p>
                    <p className="text-ink-mute">{row.existing ? "bereits eingetragen" : row.movable ? "neu berechnet" : ""}</p>
                  </li>
                ))}
              </ul>
              <ActionForm action={copyHolidaysAction}>
                <input type="hidden" name="fromYear" value={year} />
                <input type="hidden" name="toYear" value={year + 1} />
                <DialogActions>
                  {copyNew.length > 0 ? (
                    <SubmitButton pendingLabel="Wird übernommen …" data-autofocus>
                      {copyNew.length} {copyNew.length === 1 ? "Feiertag" : "Feiertage"} übernehmen
                    </SubmitButton>
                  ) : (
                    <p className="text-sm text-ink-mute">Für {year + 1} ist alles bereits eingetragen.</p>
                  )}
                </DialogActions>
              </ActionForm>
            </Dialog>
          )}
        </div>
      </Section>
    </div>
  );
}
