/**
 * Authoritative Africa/Cairo timezone helpers shared across the worker app.
 *
 * Ensures shift dates, lateness cutoffs, midnight rollovers, and overtime windows
 * always follow Egypt local time (EET UTC+2 / EEST UTC+3) regardless of device
 * timezone or UTC server environments.
 */

export const CAIRO_TZ = "Africa/Cairo";

export interface CairoParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
}

const cairoPartsFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: CAIRO_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** Extracts wall-clock date & time components in Africa/Cairo. */
export function getCairoParts(d: Date = new Date()): CairoParts {
  const safe = d instanceof Date && !Number.isNaN(d.getTime()) ? d : new Date();
  const parts = cairoPartsFormatter.formatToParts(safe);
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    if (p.type === "year") year = parseInt(p.value, 10) || year;
    else if (p.type === "month") month = parseInt(p.value, 10) || month;
    else if (p.type === "day") day = parseInt(p.value, 10) || day;
    else if (p.type === "hour") {
      const h = parseInt(p.value, 10) || 0;
      hour = h === 24 ? 0 : h;
    } else if (p.type === "minute") minute = parseInt(p.value, 10) || 0;
    else if (p.type === "second") second = parseInt(p.value, 10) || 0;
  }
  return { year, month, day, hour, minute, second };
}

/** Calendar date in Africa/Cairo as "YYYY-MM-DD". */
export function cairoYmd(d: Date = new Date()): string {
  const p = getCairoParts(d);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** Minutes after midnight in Africa/Cairo (seconds truncated, 0..1439). */
export function cairoMinutesOfDay(d: Date = new Date()): number {
  const p = getCairoParts(d);
  return p.hour * 60 + p.minute;
}

/**
 * Returns Cairo's UTC offset in milliseconds at the given UTC epoch timestamp
 * (e.g. +7,200,000 for UTC+2 or +10,800,000 for UTC+3).
 */
export function cairoOffsetMsAt(utcMs: number): number {
  const wholeSecMs = utcMs - (((utcMs % 1000) + 1000) % 1000);
  const p = getCairoParts(new Date(wholeSecMs));
  const cairoAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return cairoAsUtc - wholeSecMs;
}

/**
 * Builds the exact UTC Date corresponding to `dateYmd` + `minutes` after midnight
 * in Africa/Cairo. Handles overflow past midnight (e.g. minutes >= 1440 or < 0)
 * and two-pass DST offset correction.
 */
export function cairoAtYmdMinutes(dateYmd: string, minutes: number): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateYmd || "");
  const year = m ? Number(m[1]) : getCairoParts().year;
  const month = m ? Number(m[2]) : getCairoParts().month;
  const day = m ? Number(m[3]) : getCairoParts().day;

  const utcGuess = Date.UTC(year, month - 1, day, 0, minutes, 0, 0);
  const offset1 = cairoOffsetMsAt(utcGuess);
  const cand1 = utcGuess - offset1;
  const offset2 = cairoOffsetMsAt(cand1);
  return new Date(utcGuess - offset2);
}

/** Copy of `baseDate` at Cairo midnight + `minutes`. Handles overflow past midnight. */
export function cairoAtMinutes(baseDate: Date, minutes: number): Date {
  return cairoAtYmdMinutes(cairoYmd(baseDate), minutes);
}

/** Last millisecond (23:59:59.999) of `dateYmd` in Africa/Cairo. */
export function cairoEndOfDayMs(dateYmd: string): number {
  return cairoAtYmdMinutes(dateYmd, 1440).getTime() - 1;
}

/** Day of week in Africa/Cairo: 0 = Sunday .. 6 = Saturday. */
export function cairoDayOfWeek(dateOrYmd: Date | string = new Date()): number {
  const ymdStr = typeof dateOrYmd === "string" ? dateOrYmd : cairoYmd(dateOrYmd);
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymdStr);
  if (!m) return new Date().getUTCDay();
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0)).getUTCDay();
}

/** Formats a Date's wall-clock time in Africa/Cairo (e.g. "10:30 AM"). */
export function formatCairoTime(d: Date, locale = "en-US"): string {
  const safe = d instanceof Date && !Number.isNaN(d.getTime()) ? d : new Date();
  return safe.toLocaleTimeString(locale, {
    timeZone: CAIRO_TZ,
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Calendar day difference `toYmd - fromYmd` in days (DST-safe UTC noon math). */
export function cairoDayGap(fromYmd: string, toYmd: string): number {
  const a = /^(\d{4})-(\d{2})-(\d{2})/.exec(fromYmd || "");
  const b = /^(\d{4})-(\d{2})-(\d{2})/.exec(toYmd || "");
  if (!a || !b) return 0;
  const msA = Date.UTC(Number(a[1]), Number(a[2]) - 1, Number(a[3]), 12, 0, 0);
  const msB = Date.UTC(Number(b[1]), Number(b[2]) - 1, Number(b[3]), 12, 0, 0);
  return Math.round((msB - msA) / 86_400_000);
}

/** Shifts a YYYY-MM-DD calendar date by `deltaDays` (TZ-independent UTC noon math). */
export function addDaysToYmd(dateYmd: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateYmd || "");
  if (!m) return cairoYmd();
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays, 12, 0, 0));
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${da}`;
}
