// Reports — date/time helpers for the browser. Everything is shown in the
// SCHOOL's timezone (from the API), never the viewer's own clock.

const cache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string, opts: Intl.DateTimeFormatOptions, locale = 'en-GB'): Intl.DateTimeFormat {
  const key = locale + tz + JSON.stringify(opts);
  let f = cache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, { timeZone: tz, ...opts });
    cache.set(key, f);
  }
  return f;
}

export const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** YYYY-MM-DD of an instant in tz. */
export function localDate(iso: string | number | Date, tz: string): string {
  return fmt(tz, { year: 'numeric', month: '2-digit', day: '2-digit' }, 'en-CA').format(new Date(iso));
}

/** HH:MM (24h) of an instant in tz. */
export function localHHMM(iso: string | number | Date, tz: string): string {
  const parts = fmt(tz, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso));
  return `${parts.find((p) => p.type === 'hour')?.value ?? '00'}:${parts.find((p) => p.type === 'minute')?.value ?? '00'}`;
}

/** "10:47 am" */
export function timeStr(iso: string | number | Date, tz: string): string {
  const [h, m] = localHHMM(iso, tz).split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'pm' : 'am'}`;
}

/** "10:47 am" from "10:47" */
export function hhmmToLabel(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'pm' : 'am'}`;
}

function noon(dateIso: string): Date {
  return new Date(dateIso + 'T12:00:00Z');
}

/** "Wednesday 3 December" */
export function longDate(dateIso: string): string {
  const d = noon(dateIso);
  return `${WD[d.getUTCDay()]} ${d.getUTCDate()} ${d.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' })}`;
}

/** "Wed 3 Dec" */
export function shortDate(dateIso: string): string {
  const d = noon(dateIso);
  return `${WD[d.getUTCDay()].slice(0, 3)} ${d.getUTCDate()} ${d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })}`;
}

export function dayNum(dateIso: string): number {
  return noon(dateIso).getUTCDate();
}

export function weekday3(dateIso: string): string {
  return WD[noon(dateIso).getUTCDay()].slice(0, 3);
}

export function addDays(dateIso: string, n: number): string {
  const d = noon(dateIso);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(a: string, b: string): number {
  return Math.round((noon(b).getTime() - noon(a).getTime()) / 86400000);
}

export function relDay(dateIso: string, today: string): string {
  const n = daysBetween(today, dateIso);
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n === -1) return 'yesterday';
  return n > 0 ? `in ${n} days` : `${-n} days ago`;
}

/** Offset of tz from UTC at an instant, in ms. */
function tzOffsetMs(ms: number, tz: string): number {
  const p = fmt(tz, {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }, 'en-CA').formatToParts(new Date(ms));
  const g = (t: string) => Number(p.find((x) => x.type === t)?.value);
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - ms;
}

/** School-local date + "HH:MM" → UTC ISO string (handles BST). */
export function localToIso(dateIso: string, hhmm: string, tz: string): string {
  const [y, mo, d] = dateIso.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let ms = guess - tzOffsetMs(guess, tz);
  ms = guess - tzOffsetMs(ms, tz); // second pass across a DST change
  return new Date(ms).toISOString();
}

export function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

export function hhmmOf(minutes: number): string {
  const m = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

export function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => /[A-Za-z]/.test(w[0] ?? ''));
  return (words.length ? words : [name]).map((w) => w[0]).slice(0, 2).join('').toUpperCase() || '?';
}

export function firstName(name: string): string {
  const n = name.trim();
  return /^\+?[\d\s\-()]+$/.test(n) ? 'there' : n.split(/\s+/)[0];
}

export function durationLabel(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (!h) return `${m} min`;
  if (!m) return `${h} hour${h > 1 ? 's' : ''}`;
  return `${h}h ${m}m`;
}
