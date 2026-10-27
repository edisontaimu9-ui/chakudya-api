// Malawi calendar day (CAT, Africa/Blantyre, UTC+2, no daylight saving).
// Timestamps stay in UTC everywhere (database columns, ISO strings, logs). Only the *day bucket* that
// daily statistics are grouped by is Malawi's local calendar day, so "today" on the dashboard
// matches the day people in Malawi actually experienced. SQL uses the same zone: sql/043.

export const APP_TIME_ZONE = "Africa/Blantyre";
const OFFSET_MS = 2 * 3600 * 1000; // fallback only; Malawi has no DST

let fmt = null;
try {
  fmt = new Intl.DateTimeFormat("en-CA", { timeZone: APP_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
} catch (_) { /* runtime without tz data: use the fixed offset below */ }

/** "YYYY-MM-DD" of the Malawi calendar day that contains this instant. */
export function localDay(date = new Date()) {
  if (fmt) {
    const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  }
  return new Date(date.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

/** Last `n` Malawi days ending today, newest first. */
export function recentLocalDays(n, now = new Date()) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(localDay(new Date(now.getTime() - i * 86400000)));
  return out;
}
