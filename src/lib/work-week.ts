// Arbeitswoche der Agentur: welche Wochentage Arbeitstage sind und wann gearbeitet wird.
// Reine Rechenfunktionen ohne Datenbank – Auslastung, Versandzeiten und die Einstellungsseite
// rechnen damit auf dieselbe Weise.

export const WEEKDAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type WeekdayKey = (typeof WEEKDAY_KEYS)[number];

export const WEEKDAY_LABELS: Record<WeekdayKey, string> = {
  mon: "Montag",
  tue: "Dienstag",
  wed: "Mittwoch",
  thu: "Donnerstag",
  fri: "Freitag",
  sat: "Samstag",
  sun: "Sonntag",
};

export const WEEKDAY_SHORT: Record<WeekdayKey, string> = { mon: "Mo", tue: "Di", wed: "Mi", thu: "Do", fri: "Fr", sat: "Sa", sun: "So" };

export type WorkingDays = Record<WeekdayKey, { from: string; to: string } | null>;

/** "09:30" → 570; null bei ungültiger Angabe. */
export function minutesOfTime(time: string | null | undefined): number | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec((time ?? "").trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** Bringt eine Uhrzeit in die Form "09:30"; null bei ungültiger Angabe. */
export function normalizeTime(time: string | null | undefined): string | null {
  const minutes = minutesOfTime((time ?? "").replace(".", ":"));
  if (minutes === null) return null;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Wochentag eines Kalendertags (Date um 00:00 UTC). */
export function weekdayKey(date: Date): WeekdayKey {
  return WEEKDAY_KEYS[(date.getUTCDay() + 6) % 7];
}

export interface WorkWeek {
  /** Arbeitszeit je Wochentag in Minuten; 0 = arbeitsfrei. */
  minutes: Record<WeekdayKey, number>;
  /** Anzahl der Arbeitstage je Woche. */
  days: number;
  /** Arbeitszeit der ganzen Woche in Minuten. */
  totalMinutes: number;
}

/** Fasst die gespeicherten Arbeitszeiten zusammen. Ohne gültigen Arbeitstag gilt Montag bis Freitag. */
export function workWeek(days: WorkingDays | null | undefined): WorkWeek {
  const minutes = {} as Record<WeekdayKey, number>;
  let count = 0;
  let total = 0;
  for (const key of WEEKDAY_KEYS) {
    const day = days?.[key] ?? null;
    const from = day ? minutesOfTime(day.from) : null;
    const to = day ? minutesOfTime(day.to) : null;
    const length = from !== null && to !== null && to > from ? to - from : 0;
    minutes[key] = length;
    if (length > 0) {
      count++;
      total += length;
    }
  }
  if (count === 0) {
    for (const key of WEEKDAY_KEYS) minutes[key] = key === "sat" || key === "sun" ? 0 : 480;
    return { minutes, days: 5, totalMinutes: 2400 };
  }
  return { minutes, days: count, totalMinutes: total };
}

/** Ist der Kalendertag nach der Arbeitswoche ein Arbeitstag? Feiertage prüft der Aufrufer. */
export function isWorkingDay(week: WorkWeek, date: Date): boolean {
  return week.minutes[weekdayKey(date)] > 0;
}
