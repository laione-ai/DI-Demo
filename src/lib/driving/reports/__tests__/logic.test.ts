import { describe, it, expect } from 'vitest';
import {
  priorityFor,
  stageFor,
  dayPlanFor,
  planWarnings,
  findClash,
  reminderTimeFor,
  suggestTimes,
  localToMs,
  localTime,
  addDays,
  type DayPlan,
  type SuggestInput,
} from '../logic';
import type { WeeklyHours } from '../../types';

const TZ = 'Europe/London';
const allWeek = { start: '09:00', end: '19:00' };
const HOURS: WeeklyHours = { mon: allWeek, tue: allWeek, wed: allWeek, thu: allWeek, fri: allWeek, sat: { start: '09:00', end: '14:00' }, sun: null };

// Fixed "today": Monday 7 December 2099 (GMT), 08:00
const TODAY = '2099-12-07';
const NOW = localToMs(TODAY, '08:00', TZ);

function plans(days: number, overrides: Record<string, Partial<DayPlan>> = {}): Record<string, DayPlan> {
  const out: Record<string, DayPlan> = {};
  for (let i = 0; i < days; i++) {
    const d = addDays(TODAY, i);
    out[d] = { ...dayPlanFor(HOURS, undefined, d), ...(overrides[d] ?? {}) };
  }
  return out;
}

function input(partial: Partial<SuggestInput>): SuggestInput {
  return {
    prefs: [],
    plans: plans(21),
    busy: [],
    durationMin: 60,
    tz: TZ,
    today: TODAY,
    nowMs: NOW,
    earliestMs: NOW + 60 * 60 * 1000,
    priority: 'Low',
    ...partial,
  };
}

const at = (date: string, t: string) => new Date(localToMs(date, t, TZ)).toISOString();

describe('priorityFor', () => {
  it('uses the test date: <2 weeks High, <4 weeks Medium, otherwise Low', () => {
    expect(priorityFor(3)).toBe('High');
    expect(priorityFor(13)).toBe('High');
    expect(priorityFor(14)).toBe('Medium');
    expect(priorityFor(27)).toBe('Medium');
    expect(priorityFor(28)).toBe('Low');
    expect(priorityFor(null)).toBe('Low');
    expect(priorityFor(-2)).toBe('Low'); // test already happened
  });
});

describe('stageFor — one meaning for the class pill', () => {
  it('labels enquiries, booked classes and finished ones', () => {
    expect(stageFor(0, 0).label).toBe('Enquiry only');
    expect(stageFor(0, 1).label).toBe('1st class booked');
    expect(stageFor(2, 1).label).toBe('3rd class booked');
    expect(stageFor(2, 0).label).toBe('2 classes done');
    expect(stageFor(1, 0).label).toBe('1 class done');
  });
});

describe('dayPlanFor + planWarnings', () => {
  it('weekly hours, override with breaks, and days off', () => {
    expect(dayPlanFor(HOURS, undefined, '2099-12-13').open).toBe(false); // Sunday
    const p = dayPlanFor(HOURS, { available_date: TODAY, start_time: '13:00:00', end_time: '19:00:00', breaks: [{ start: '15:00', end: '16:00' }], reason: 'Admin' }, TODAY);
    expect(p).toMatchObject({ open: true, start: '13:00', end: '19:00', reason: 'Admin' });
    expect(dayPlanFor(HOURS, { available_date: TODAY, start_time: null, end_time: null, reason: 'Training' }, TODAY).open).toBe(false);
  });

  it('warns (but does not block) outside hours, in a break, or on a day off', () => {
    const p: DayPlan = { date: TODAY, open: true, start: '09:00', end: '17:00', breaks: [{ start: '12:00', end: '13:00' }], reason: null };
    expect(planWarnings(p, localToMs(TODAY, '10:47', TZ), localToMs(TODAY, '11:47', TZ), TZ)).toEqual([]);
    expect(planWarnings(p, localToMs(TODAY, '16:30', TZ), localToMs(TODAY, '17:30', TZ), TZ)[0]).toContain('Outside working hours');
    expect(planWarnings(p, localToMs(TODAY, '11:30', TZ), localToMs(TODAY, '12:30', TZ), TZ)[0]).toContain('break');
    expect(planWarnings({ ...p, open: false, reason: 'Annual leave' }, 0, 1, TZ)[0]).toContain('Annual leave');
  });
});

describe('findClash', () => {
  const busy = [{ id: 'L1', start: localToMs(TODAY, '10:00', TZ), end: localToMs(TODAY, '11:00', TZ), learnerName: 'Ana' }];
  it('detects overlaps to the minute, allows back-to-back, ignores the lesson being moved', () => {
    expect(findClash(busy, localToMs(TODAY, '10:59', TZ), localToMs(TODAY, '11:30', TZ))?.id).toBe('L1');
    expect(findClash(busy, localToMs(TODAY, '11:00', TZ), localToMs(TODAY, '12:00', TZ))).toBeNull();
    expect(findClash(busy, localToMs(TODAY, '10:30', TZ), localToMs(TODAY, '11:30', TZ), 'L1')).toBeNull();
  });
});

describe('reminderTimeFor', () => {
  it('day before at 6pm, morning at 8am, 2 hours before (UK time, BST aware)', () => {
    const start = at('2099-07-10', '14:00'); // summer: BST
    expect(localTime(reminderTimeFor('day_before', start, TZ), TZ)).toBe('18:00');
    expect(reminderTimeFor('day_before', start, TZ).slice(0, 10)).toBe('2099-07-09');
    expect(localTime(reminderTimeFor('morning', start, TZ), TZ)).toBe('08:00');
    expect(localTime(reminderTimeFor('two_hours', start, TZ), TZ)).toBe('12:00');
  });
});

describe('suggestTimes — AI booking from the learner\'s preferences', () => {
  it('confirms preferred times that are free', () => {
    const r = suggestTimes(input({
      prefs: [
        { date: '2099-12-08', from: '10:00', text: 'Tue 10am' },
        { date: '2099-12-09', from: '17:00', to: '19:00', text: 'Wed evening' },
        { date: '2099-12-12', from: '09:00', to: '12:00', text: 'Sat morning' },
      ],
    }));
    expect(r.checks.map((c) => c.status)).toEqual(['available', 'available', 'available']);
    expect(r.options.map((o) => localTime(o.start, TZ))).toEqual(['10:00', '17:00', '09:00']);
    expect(r.options.every((o) => o.kind === 'preferred')).toBe(true);
  });

  it('explains why a preference fails and offers the nearest free time instead', () => {
    const r = suggestTimes(input({
      plans: plans(21, { '2099-12-09': { open: false, start: null, end: null, reason: 'Training day' } }),
      busy: [{ id: 'B', start: localToMs('2099-12-08', '10:00', TZ), end: localToMs('2099-12-08', '11:00', TZ), learnerName: 'Ana' }],
      prefs: [
        { date: '2099-12-08', from: '10:00' }, // booked
        { date: '2099-12-09', from: '10:00' }, // day off
        { date: '2099-12-10', from: '20:00' }, // after hours
      ],
    }));
    expect(r.checks[0].reason).toContain('Already booked (Ana, 10:00–11:00)');
    expect(r.checks[1].reason).toContain('Training day');
    expect(r.checks[2].reason).toContain('Outside working hours');
    // nearest alternatives
    // 09:00 and 11:00 are equally close to 10:00 — the earlier one wins
    expect(localTime(r.checks[0].option!.start, TZ)).toBe('09:00');
    expect(r.checks[1].option!.start.slice(0, 10)).toBe('2099-12-10'); // next working day
    expect(localTime(r.checks[2].option!.start, TZ)).toBe('18:00'); // latest start that fits by 19:00
    expect(r.options.every((o) => o.kind === 'nearest')).toBe(true);
  });

  it('marks past preferences and still produces 3 options (extra AI picks)', () => {
    const r = suggestTimes(input({ prefs: [{ date: '2099-12-01', from: '10:00' }], priority: 'High' }));
    expect(r.checks[0].status).toBe('past');
    expect(r.options).toHaveLength(3);
    expect(r.options.every((o) => o.kind === 'extra')).toBe(true);
    // High priority: soonest days, starting today (after "earliest")
    expect(r.options[0].start.slice(0, 10)).toBe(TODAY);
  });

  it('never suggests a slot that clashes, sits in a break, or is too soon', () => {
    const busy = [{ id: 'B', start: localToMs(TODAY, '09:00', TZ), end: localToMs(TODAY, '13:00', TZ) }];
    const r = suggestTimes(input({
      busy,
      plans: plans(21, { [TODAY]: { breaks: [{ start: '13:00', end: '14:00' }] } }),
      priority: 'High',
    }));
    const first = r.options[0];
    expect(first.start.slice(0, 10)).toBe(TODAY);
    expect(localTime(first.start, TZ) >= '14:00').toBe(true);
  });

  it('a range preference is matched by the first free start inside it', () => {
    const busy = [{ id: 'B', start: localToMs('2099-12-12', '09:00', TZ), end: localToMs('2099-12-12', '10:30', TZ) }];
    const r = suggestTimes(input({ busy, prefs: [{ date: '2099-12-12', from: '09:00', to: '12:00' }] }));
    expect(r.checks[0].status).toBe('available');
    expect(localTime(r.checks[0].option!.start, TZ)).toBe('10:30');
  });
});
