// ============================================================
// Reports — pure logic (no database). Unit-tested.
//
//   - priority from the driving test date
//   - class "stage" for a learner
//   - an instructor's working plan for a day (hours, breaks, day off)
//   - turning the instructor's "my availability" choice into overrides
//   - warnings / clashes for a proposed booking
//   - reminder times for the instructor-chosen reminders
//   - "AI booking": check the learner's preferred dates/times against
//     the instructor's real diary, and suggest the best alternatives
// ============================================================

import type { PreferredSlot, ReminderKey, WeeklyHours, BreakPeriod } from '../types';
import { schoolLocalToUtc } from '../config';

export type Priority = 'High' | 'Medium' | 'Low';

const MIN = 60 * 1000;

// -------------------------------------------------------
// Dates and times in the school's timezone
// -------------------------------------------------------

/** YYYY-MM-DD of an instant, in `tz`. */
export function localDate(at: Date | number | string, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(at));
}

/** HH:MM (24h) of an instant, in `tz`. */
export function localTime(at: Date | number | string, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(at));
  const h = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const m = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${h}:${m}`;
}

/** Add whole days to a YYYY-MM-DD date. */
export function addDays(dateIso: string, n: number): string {
  const d = new Date(dateIso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Whole days from `a` to `b` (both YYYY-MM-DD). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / (24 * 3600 * 1000));
}

/** Epoch ms of a school-local date + time. */
export function localToMs(dateIso: string, hhmm: string, tz: string): number {
  return Date.parse(schoolLocalToUtc(dateIso, hhmm.slice(0, 5), tz));
}

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export function weekdayKey(dateIso: string): (typeof DAY_KEYS)[number] {
  return DAY_KEYS[new Date(dateIso + 'T12:00:00Z').getUTCDay()];
}

export function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// -------------------------------------------------------
// Priority and stage
// -------------------------------------------------------

/** Under 2 weeks to the test: High. Under 4 weeks: Medium. Otherwise (or no test): Low. */
export function priorityFor(daysToTest: number | null | undefined): Priority {
  if (daysToTest === null || daysToTest === undefined || daysToTest < 0) return 'Low';
  if (daysToTest < 14) return 'High';
  if (daysToTest < 28) return 'Medium';
  return 'Low';
}

export interface Stage {
  /** Lessons already done. */
  completed: number;
  /** Lessons booked in the future. */
  upcoming: number;
  label: string;
  kind: 'enquiry' | 'booked' | 'done';
}

/**
 * One clear meaning for the "class" pill:
 *   no lessons at all        → "Enquiry only"
 *   a lesson booked          → "3rd class booked" (the number of the NEXT class)
 *   lessons done, none booked → "2 classes done"
 */
export function stageFor(completed: number, upcoming: number): Stage {
  if (completed <= 0 && upcoming <= 0) return { completed: 0, upcoming: 0, label: 'Enquiry only', kind: 'enquiry' };
  if (upcoming > 0) return { completed, upcoming, label: `${ordinal(completed + 1)} class booked`, kind: 'booked' };
  return { completed, upcoming, label: `${completed} class${completed === 1 ? '' : 'es'} done`, kind: 'done' };
}

// -------------------------------------------------------
// An instructor's plan for one day
// -------------------------------------------------------

export interface DayPlan {
  date: string;
  open: boolean;
  start: string | null;
  end: string | null;
  breaks: BreakPeriod[];
  /** Why it differs from the normal week (from the instructor's override), if any. */
  reason: string | null;
  /** True when the instructor changed this day (an override), false for the normal week. */
  custom: boolean;
}

export interface OverrideRow {
  available_date: string;
  start_time: string | null;
  end_time: string | null;
  breaks?: BreakPeriod[] | null;
  reason?: string | null;
}

/** Same rules as availability-service: an override wins; null times = day off. */
export function dayPlanFor(
  defaultHours: WeeklyHours | null | undefined,
  override: OverrideRow | undefined,
  dateIso: string,
): DayPlan {
  if (override) {
    const open = !!override.start_time && !!override.end_time;
    return {
      date: dateIso,
      open,
      start: open ? override.start_time!.slice(0, 5) : null,
      end: open ? override.end_time!.slice(0, 5) : null,
      breaks: (override.breaks ?? []).map((b) => ({ start: b.start.slice(0, 5), end: b.end.slice(0, 5) })),
      reason: override.reason ?? null,
      custom: true,
    };
  }
  const hours = defaultHours?.[weekdayKey(dateIso)] ?? null;
  return {
    date: dateIso,
    open: !!hours,
    start: hours ? hours.start.slice(0, 5) : null,
    end: hours ? hours.end.slice(0, 5) : null,
    breaks: [],
    reason: null,
    custom: false,
  };
}

// -------------------------------------------------------
// "My availability": the instructor changes a day (or a run of days)
// -------------------------------------------------------

export type AvailabilityMode = 'normal' | 'off' | 'custom';

export interface AvailabilityDeclaration {
  /** normal = the usual weekly hours; off = not working; custom = different hours. */
  mode: AvailabilityMode;
  /** For 'custom': HH:MM */
  start?: string | null;
  end?: string | null;
  /** Times they can't do within the day (lunch, an appointment…). */
  blocks?: BreakPeriod[];
  /** Shown in the diary, e.g. "Holiday", "Dentist". */
  note?: string | null;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A problem with the declaration, in plain words, or null when it's fine. */
export function validateDeclaration(d: AvailabilityDeclaration): string | null {
  if (!['normal', 'off', 'custom'].includes(d.mode)) return 'Pick normal hours, not working, or different hours.';
  if (d.mode === 'custom') {
    if (!d.start || !HHMM.test(d.start) || !d.end || !HHMM.test(d.end)) return 'Enter a start and finish time, like 09:00 and 17:30.';
    if (toMinutes(d.start) >= toMinutes(d.end)) return 'The finish time must be after the start time.';
  }
  const blocks = d.mode === 'off' ? [] : d.blocks ?? [];
  if (blocks.length > 8) return 'That is a lot of separate times. Add 8 at most.';
  for (const b of blocks) {
    if (!HHMM.test(b.start) || !HHMM.test(b.end)) return 'Each time you can\'t do needs a start and finish, like 13:00 to 14:00.';
    if (toMinutes(b.start) >= toMinutes(b.end)) return 'Each time you can\'t do must finish after it starts.';
  }
  if ((d.note ?? '').length > 120) return 'Keep the note under 120 characters.';
  return null;
}

/**
 * The override row for one date, or null when the day should simply follow
 * the normal weekly hours (no override).
 */
export function overrideFor(
  d: AvailabilityDeclaration,
  defaultHours: WeeklyHours | null | undefined,
  dateIso: string,
): OverrideRow | null {
  const note = d.note?.trim() || null;
  const blocks = [...(d.mode === 'off' ? [] : d.blocks ?? [])].sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
  if (d.mode === 'off') return { available_date: dateIso, start_time: null, end_time: null, breaks: [], reason: note };
  if (d.mode === 'custom') {
    return { available_date: dateIso, start_time: d.start!, end_time: d.end!, breaks: blocks, reason: note };
  }
  const hours = defaultHours?.[weekdayKey(dateIso)] ?? null;
  if (!hours) return null; // normally not working that weekday: nothing to change
  if (!blocks.length && !note) return null; // exactly the normal week
  return { available_date: dateIso, start_time: hours.start.slice(0, 5), end_time: hours.end.slice(0, 5), breaks: blocks, reason: note };
}

// -------------------------------------------------------
// Booking checks
// -------------------------------------------------------

export interface Busy {
  id: string;
  start: number;
  end: number;
  learnerName?: string;
}

/** The first existing lesson that overlaps [startMs, endMs), ignoring `excludeId`. */
export function findClash(busy: Busy[], startMs: number, endMs: number, excludeId?: string | null): Busy | null {
  return busy.find((b) => b.id !== excludeId && startMs < b.end && endMs > b.start) ?? null;
}

/**
 * Soft warnings for a booking the instructor makes by hand: they can still
 * go ahead (it's their diary), but should know it's outside their plan.
 */
export function planWarnings(plan: DayPlan | undefined, startMs: number, endMs: number, tz: string): string[] {
  if (!plan) return [];
  const startLocal = localTime(startMs, tz);
  const endLocal = localTime(endMs, tz);
  const sameDay = localDate(endMs - 1, tz) === plan.date;
  if (!plan.open) {
    return [`This is a day off${plan.reason ? ` (${plan.reason})` : ''}.`];
  }
  const warnings: string[] = [];
  if (
    toMinutes(startLocal) < toMinutes(plan.start!) ||
    !sameDay ||
    toMinutes(endLocal === '00:00' ? '24:00' : endLocal) > toMinutes(plan.end!)
  ) {
    warnings.push(`Outside working hours (${plan.start}–${plan.end}).`);
  }
  for (const b of plan.breaks) {
    if (toMinutes(startLocal) < toMinutes(b.end) && toMinutes(endLocal) > toMinutes(b.start)) {
      warnings.push(`Overlaps a time marked not available (${b.start}–${b.end}).`);
    }
  }
  return warnings;
}

// -------------------------------------------------------
// Reminders
// -------------------------------------------------------

export const REMINDER_OPTIONS: Array<{ key: Exclude<ReminderKey, 'manual'>; label: string }> = [
  { key: 'day_before', label: 'The day before (6pm)' },
  { key: 'morning', label: 'On the morning of the class (8am)' },
  { key: 'two_hours', label: '2 hours before the class' },
];

/** When an instructor-chosen reminder goes out. */
export function reminderTimeFor(key: ReminderKey, startsAt: string, tz: string): string {
  const day = localDate(startsAt, tz);
  if (key === 'day_before') return new Date(localToMs(addDays(day, -1), '18:00', tz)).toISOString();
  if (key === 'morning') return new Date(localToMs(day, '08:00', tz)).toISOString();
  if (key === 'two_hours') return new Date(Date.parse(startsAt) - 120 * MIN).toISOString();
  return new Date().toISOString();
}

export const REMINDER_SEQUENCE: Record<ReminderKey, number> = {
  day_before: 101,
  morning: 102,
  two_hours: 103,
  manual: 200,
};

// -------------------------------------------------------
// AI booking: preferences vs the diary
// -------------------------------------------------------

export interface SuggestInput {
  prefs: PreferredSlot[];
  /** Day plans keyed by YYYY-MM-DD, covering today … today + horizon. */
  plans: Record<string, DayPlan>;
  busy: Busy[];
  durationMin: number;
  tz: string;
  today: string;
  nowMs: number;
  /** Nothing earlier than this is suggested (e.g. now + 1 hour). */
  earliestMs: number;
  priority: Priority;
  /** Learner's general preferences, used for extra suggestions. */
  preferredTimes?: string[];
  horizonDays?: number;
  wanted?: number;
}

export interface SuggestOption {
  start: string;
  end: string;
  kind: 'preferred' | 'nearest' | 'extra';
  prefIndex: number | null;
  note: string;
}

export interface PrefCheck {
  index: number;
  pref: PreferredSlot;
  status: 'available' | 'unavailable' | 'past';
  reason: string | null;
  /** The matched time, or the nearest free alternative. */
  option: SuggestOption | null;
}

export interface SuggestResult {
  checks: PrefCheck[];
  options: SuggestOption[];
}

const STEP_MIN = 15;

function describeBusy(b: Busy, tz: string): string {
  return `${b.learnerName ? `${b.learnerName}, ` : ''}${localTime(b.start, tz)}–${localTime(b.end, tz)}`;
}

/** Why [s, s+dur) can't be booked, or null if it can. */
function blocker(input: SuggestInput, startMs: number): string | null {
  const { plans, busy, durationMin, tz, earliestMs, nowMs } = input;
  const endMs = startMs + durationMin * MIN;
  if (startMs < nowMs) return 'That time has already passed.';
  if (startMs < earliestMs) return 'Too soon to book.';
  const date = localDate(startMs, tz);
  const plan = plans[date];
  if (!plan || !plan.open) return `Not working that day${plan?.reason ? ` (${plan.reason})` : ''}.`;
  const s = toMinutes(localTime(startMs, tz));
  const e = s + durationMin;
  if (s < toMinutes(plan.start!) || e > toMinutes(plan.end!) || localDate(endMs - 1, tz) !== date) {
    return `Outside working hours (${plan.start}–${plan.end}).`;
  }
  const br = plan.breaks.find((b) => s < toMinutes(b.end) && e > toMinutes(b.start));
  if (br) return `Not available then (${br.start}–${br.end}).`;
  const clash = findClash(busy, startMs, endMs);
  if (clash) return `Already booked (${describeBusy(clash, tz)}).`;
  return null;
}

/** Every free start on a day, on a 15-minute grid. */
function freeStartsOn(input: SuggestInput, date: string): number[] {
  const plan = input.plans[date];
  if (!plan || !plan.open) return [];
  const out: number[] = [];
  const first = toMinutes(plan.start!);
  const last = toMinutes(plan.end!) - input.durationMin;
  for (let m = first; m <= last; m += STEP_MIN) {
    const hh = String(Math.floor(m / 60)).padStart(2, '0');
    const mm = String(m % 60).padStart(2, '0');
    const ms = localToMs(date, `${hh}:${mm}`, input.tz);
    if (blocker(input, ms) === null) out.push(ms);
  }
  return out;
}

function closestTo(starts: number[], targetMinutes: number, tz: string): number | null {
  let best: number | null = null;
  let bestDiff = Infinity;
  for (const s of starts) {
    const diff = Math.abs(toMinutes(localTime(s, tz)) - targetMinutes);
    // On a tie prefer whole/half hours, then the earlier time
    const tieBreak = toMinutes(localTime(s, tz)) % 30 === 0 ? 0 : 0.5;
    if (diff + tieBreak < bestDiff) {
      best = s;
      bestDiff = diff + tieBreak;
    }
  }
  return best;
}

function option(input: SuggestInput, startMs: number, kind: SuggestOption['kind'], prefIndex: number | null, note: string): SuggestOption {
  return {
    start: new Date(startMs).toISOString(),
    end: new Date(startMs + input.durationMin * MIN).toISOString(),
    kind,
    prefIndex,
    note,
  };
}

const TIME_OF_DAY: Record<string, string> = {
  morning: '10:00',
  mornings: '10:00',
  afternoon: '14:00',
  afternoons: '14:00',
  evening: '18:00',
  evenings: '18:00',
  weekend: '10:00',
  weekends: '10:00',
};

/**
 * Check each preferred date/time against the diary. A preference with a
 * range ("Saturday morning") matches the first free start inside it.
 * When a preference can't be met, offer the nearest free time instead
 * (same day first, then the following days). If that still gives fewer
 * than `wanted` options, add extra picks: urgent learners (test soon) get
 * the soonest days, relaxed ones get spaced-out days.
 */
export function suggestTimes(input: SuggestInput): SuggestResult {
  const { prefs, tz, today, durationMin } = input;
  const horizon = input.horizonDays ?? 21;
  const wanted = input.wanted ?? 3;
  const checks: PrefCheck[] = [];
  const options: SuggestOption[] = [];
  const taken = new Set<number>();
  const push = (o: SuggestOption | null) => {
    if (!o) return;
    const ms = Date.parse(o.start);
    if (taken.has(ms)) return;
    taken.add(ms);
    options.push(o);
  };

  prefs.forEach((pref, index) => {
    const label = pref.text || `${pref.date} ${pref.from}${pref.to ? `–${pref.to}` : ''}`;
    const windowStart = localToMs(pref.date, pref.from, tz);
    const windowEnd = pref.to ? localToMs(pref.date, pref.to, tz) : windowStart + durationMin * MIN;

    if (pref.date < today || windowEnd <= input.nowMs) {
      checks.push({ index, pref, status: 'past', reason: 'This date has already passed.', option: null });
      return;
    }

    let match: number | null = null;
    for (let s = windowStart; s + durationMin * MIN <= windowEnd; s += STEP_MIN * MIN) {
      if (blocker(input, s) === null) {
        match = s;
        break;
      }
    }
    if (match !== null) {
      const o = option(input, match, 'preferred', index, `Matches their choice: ${label}`);
      checks.push({ index, pref, status: 'available', reason: null, option: o });
      push(o);
      return;
    }

    const reason = blocker(input, Math.max(windowStart, input.earliestMs)) ?? 'No free slot of that length in that window.';

    // Nearest free alternative: same day, then up to 7 days after
    const target = toMinutes(pref.from);
    let alt: number | null = null;
    for (let d = 0; d <= 7 && alt === null; d++) {
      const date = addDays(pref.date, d);
      if (date < today) continue;
      alt = closestTo(freeStartsOn(input, date).filter((s) => !taken.has(s)), target, tz);
    }
    const altOption = alt !== null
      ? option(input, alt, 'nearest', index, `Nearest free time to: ${label}`)
      : null;
    checks.push({ index, pref, status: 'unavailable', reason, option: altOption });
    push(altOption);
  });

  // Extra picks until we have `wanted` options
  if (options.length < wanted) {
    const cfg =
      input.priority === 'High' ? { from: 0, step: 1 }
        : input.priority === 'Medium' ? { from: 1, step: 2 }
        : { from: 2, step: 3 };
    const prefTimes = (input.preferredTimes ?? [])
      .map((t) => TIME_OF_DAY[t.trim().toLowerCase()] ?? (/^\d{1,2}:\d{2}$/.test(t.trim()) ? t.trim() : null))
      .filter((t): t is string => !!t);
    const prefFrom = prefs.find((p) => p.date >= today)?.from;
    const target = toMinutes(prefTimes[0] ?? prefFrom ?? '10:00');
    const usedDays = new Set(options.map((o) => localDate(o.start, tz)));

    let offset = cfg.from;
    for (let tries = 0; tries < horizon && options.length < wanted; tries++) {
      const date = addDays(today, offset);
      if (!usedDays.has(date)) {
        const best = closestTo(freeStartsOn(input, date).filter((s) => !taken.has(s)), target, tz);
        if (best !== null) {
          push(option(
            input,
            best,
            'extra',
            null,
            input.priority === 'High'
              ? 'AI pick: one of the soonest free times (test is close)'
              : 'AI pick: a free time that spaces lessons out',
          ));
          usedDays.add(date);
          offset += cfg.step;
          continue;
        }
      }
      offset += 1;
    }
  }

  options.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  return { checks, options };
}
