// ============================================================
// Reports — loading data for the page (server only).
// Every query is scoped by account_id.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import type { BookingSystem, DrivingSchoolConfig, PreferredSlot, WeeklyHours, ReminderKey } from '../types';
import { loadSchoolConfig } from '../config';
import {
  addDays,
  dayPlanFor,
  daysBetween,
  localDate,
  localToMs,
  priorityFor,
  stageFor,
  REMINDER_OPTIONS,
  weekdayKey,
  type Busy,
  type DayPlan,
  type OverrideRow,
} from './logic';
import type {
  ActiveItemDTO,
  BoardDTO,
  CalendarDTO,
  DayCount,
  DayMark,
  InstructorDTO,
  LearnerDTO,
  LessonBrief,
  ReminderDTO,
} from './dto';

/** Lesson statuses that are still "on" (they block the diary). */
export const ACTIVE_STATUSES = [
  'scheduled',
  'reminder_sent',
  'confirmed',
  'pending_approval',
  'reschedule_requested',
] as const;

export const PROSPECT_DAYS = 7;
export const ACTIVE_DAYS = 7;

type Row = Record<string, unknown>;

// -------------------------------------------------------
// Small mappers
// -------------------------------------------------------

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length ? v : null;
}

export function toLessonBrief(l: Row): LessonBrief {
  const instructor = (l.instructor ?? null) as Row | null;
  return {
    id: l.id as string,
    starts_at: l.starts_at as string,
    ends_at: l.ends_at as string,
    duration_minutes: (l.duration_minutes as number) ?? Math.round((Date.parse(l.ends_at as string) - Date.parse(l.starts_at as string)) / 60000),
    status: l.status as LessonBrief['status'],
    lesson_type: (l.lesson_type as string) ?? 'standard',
    instructor_id: l.instructor_id as string,
    instructor_name: (instructor?.full_name as string) ?? 'Instructor',
    notes: str(l.notes),
    booked_via: str(l.booked_via),
    completed_at: str(l.completed_at),
  };
}

const AUTO_LABELS: Record<string, string> = {
  initial_12h: 'Automatic: 12 hours before',
  final_1h: 'Automatic: 1 hour before',
  final_2h: 'Automatic: 2 hours before',
  follow_up: 'Automatic follow-up',
};

export function toReminderDTO(r: Row): ReminderDTO {
  const key = (r.reminder_key as ReminderKey | null) ?? null;
  const label = key === 'manual'
    ? 'Sent by hand'
    : key
      ? REMINDER_OPTIONS.find((o) => o.key === key)?.label ?? key
      : AUTO_LABELS[r.reminder_type as string] ?? 'Reminder';
  return {
    id: r.id as string,
    key,
    label,
    scheduled_at: r.scheduled_at as string,
    sent_at: str(r.sent_at),
    status: r.status as ReminderDTO['status'],
    error: str(r.error_message),
  };
}

function countByDay(dates: string[], from: string, days: number): DayCount[] {
  const out: DayCount[] = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(from, i);
    out.push({ date, count: dates.filter((d) => d === date).length });
  }
  return out;
}

// -------------------------------------------------------
// Instructors and their day plans
// -------------------------------------------------------

export interface InstructorRow {
  id: string;
  full_name: string;
  transmission_type: string | null;
  default_hours: WeeklyHours | null;
  min_notice_hours: number | null;
  lesson_duration_minutes: number | null;
}

export async function loadInstructors(db: SupabaseClient, accountId: string): Promise<InstructorRow[]> {
  const { data, error } = await db
    .from('instructors')
    .select('id, full_name, transmission_type, default_hours, min_notice_hours, lesson_duration_minutes')
    .eq('account_id', accountId)
    .eq('is_active', true)
    .order('full_name');
  if (error) throw error;
  return (data ?? []) as InstructorRow[];
}

/** Day plans for one instructor, keyed by date, for [from, to]. */
export async function loadPlans(
  db: SupabaseClient,
  accountId: string,
  instructor: InstructorRow,
  from: string,
  to: string,
): Promise<Record<string, DayPlan>> {
  const { data, error } = await db
    .from('instructor_availability')
    .select('available_date, start_time, end_time, breaks, reason')
    .eq('instructor_id', instructor.id)
    .eq('account_id', accountId)
    .gte('available_date', from)
    .lte('available_date', to);
  if (error) throw error;
  const overrides = new Map<string, OverrideRow>(
    ((data ?? []) as OverrideRow[]).map((o) => [o.available_date, o]),
  );
  const plans: Record<string, DayPlan> = {};
  for (let d = from; d <= to; d = addDays(d, 1)) {
    plans[d] = dayPlanFor(instructor.default_hours, overrides.get(d), d);
  }
  return plans;
}

/** An instructor's lessons that block the diary in [fromMs, toMs). */
export async function loadBusy(
  db: SupabaseClient,
  accountId: string,
  instructorId: string,
  fromMs: number,
  toMs: number,
): Promise<Busy[]> {
  const { data, error } = await db
    .from('lessons')
    .select('id, starts_at, ends_at, status, learner:learners(full_name)')
    .eq('account_id', accountId)
    .eq('instructor_id', instructorId)
    .in('status', [...ACTIVE_STATUSES, 'completed', 'no_show'])
    .lt('starts_at', new Date(toMs).toISOString())
    .gt('ends_at', new Date(fromMs).toISOString());
  if (error) throw error;
  return ((data ?? []) as Row[]).map((l) => ({
    id: l.id as string,
    start: Date.parse(l.starts_at as string),
    end: Date.parse(l.ends_at as string),
    learnerName: ((l.learner as Row | null)?.full_name as string) ?? undefined,
  }));
}

// -------------------------------------------------------
// Learners
// -------------------------------------------------------

const LEARNER_COLUMNS =
  'id, full_name, phone, contact_id, created_at, age, postcode, licence_type, transmission_preference, ' +
  'experience_level, goal, preferred_language, language_confirmed, lessons_per_week, preferred_days, ' +
  'preferred_times, preferred_slots, test_date, test_status, lessons_completed, reviewed_at, ' +
  'attention_note, attention_at';

const LESSON_SELECT = '*, instructor:instructors(full_name)';

const PAGE = 1000; // Supabase's default max rows per request
const MAX_PAGES = 10;
const IN_CHUNK = 100; // ids per .in() filter, to keep request URLs short

function chunks<T>(list: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Every message each contact typed to us since `fromIso`, newest first,
 * keyed by contact id. Taps on our reply buttons (reminder "Confirm" etc.)
 * are not counted as getting in touch.
 */
async function loadInboundTouches(
  db: SupabaseClient,
  accountId: string,
  fromIso: string,
  endIso: string,
): Promise<Map<string, string[]>> {
  const touches = new Map<string, string[]>();
  const { data: convs, error } = await db
    .from('conversations')
    .select('id, contact_id')
    .eq('account_id', accountId)
    .gte('last_message_at', fromIso)
    .limit(PAGE);
  if (error) throw error;
  const convToContact = new Map(((convs ?? []) as Row[]).map((c) => [c.id as string, c.contact_id as string]));

  for (const ids of chunks([...convToContact.keys()])) {
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data: msgs, error: mErr } = await db
        .from('messages')
        .select('conversation_id, created_at, interactive_reply_id')
        .in('conversation_id', ids)
        .eq('sender_type', 'customer')
        .gte('created_at', fromIso)
        .lt('created_at', endIso)
        .order('created_at', { ascending: false })
        .range(page * PAGE, page * PAGE + PAGE - 1);
      if (mErr) throw mErr;
      const list = (msgs ?? []) as Row[];
      for (const m of list) {
        if (m.interactive_reply_id) continue;
        const contact = convToContact.get(m.conversation_id as string);
        if (!contact) continue;
        if (!touches.has(contact)) touches.set(contact, []);
        touches.get(contact)!.push(m.created_at as string);
      }
      if (list.length < PAGE) break;
    }
  }
  return touches;
}

/** Which learners can still be sent a free-form WhatsApp message (24h window). */
async function openWindows(db: SupabaseClient, contactIds: string[], nowMs: number): Promise<Set<string>> {
  const open = new Set<string>();
  if (!contactIds.length) return open;
  const { data: convs } = await db
    .from('conversations')
    .select('id, contact_id')
    .in('contact_id', contactIds);
  const convToContact = new Map(((convs ?? []) as Row[]).map((c) => [c.id as string, c.contact_id as string]));
  if (!convToContact.size) return open;
  const { data: msgs } = await db
    .from('messages')
    .select('conversation_id')
    .in('conversation_id', [...convToContact.keys()])
    .eq('sender_type', 'customer')
    .gte('created_at', new Date(nowMs - 24 * 3600 * 1000).toISOString());
  for (const m of (msgs ?? []) as Row[]) {
    const contact = convToContact.get(m.conversation_id as string);
    if (contact) open.add(contact);
  }
  return open;
}

/** Turn learner rows into the page's learner shape (stage, priority, lessons…). */
export async function buildLearners(
  db: SupabaseClient,
  accountId: string,
  rows: Row[],
  tz: string,
  now: Date,
): Promise<Map<string, LearnerDTO>> {
  const out = new Map<string, LearnerDTO>();
  if (!rows.length) return out;
  const ids = rows.map((r) => r.id as string);
  const today = localDate(now, tz);

  const { data: lessons } = await db
    .from('lessons')
    .select(LESSON_SELECT)
    .eq('account_id', accountId)
    .in('learner_id', ids)
    .in('status', [...ACTIVE_STATUSES, 'completed'])
    .order('starts_at', { ascending: true });

  const byLearner = new Map<string, Row[]>();
  for (const l of (lessons ?? []) as Row[]) {
    const k = l.learner_id as string;
    if (!byLearner.has(k)) byLearner.set(k, []);
    byLearner.get(k)!.push(l);
  }

  const windows = await openWindows(
    db,
    rows.map((r) => r.contact_id as string).filter(Boolean),
    now.getTime(),
  );

  for (const r of rows) {
    const mine = byLearner.get(r.id as string) ?? [];
    const completedInDb = mine.filter((l) => l.status === 'completed' && l.lesson_type !== 'mock_test').length;
    const completed = Math.max((r.lessons_completed as number) ?? 0, completedInDb);
    const upcoming = mine
      .filter((l) => (ACTIVE_STATUSES as readonly string[]).includes(l.status as string) && Date.parse(l.ends_at as string) > now.getTime())
      .map(toLessonBrief);
    const testDate = str(r.test_date);
    const days = testDate ? daysBetween(today, testDate) : null;
    const prefs = Array.isArray(r.preferred_slots) ? (r.preferred_slots as PreferredSlot[]) : [];

    out.set(r.id as string, {
      id: r.id as string,
      name: (r.full_name as string) || (r.phone as string),
      phone: r.phone as string,
      contacted_at: r.created_at as string,
      contacted_date: localDate(r.created_at as string, tz),
      contacted_dates: [localDate(r.created_at as string, tz)],
      age: (r.age as number) ?? null,
      postcode: str(r.postcode),
      licence_type: (str(r.licence_type) as LearnerDTO['licence_type']) ?? null,
      transmission: (str(r.transmission_preference) as LearnerDTO['transmission']) ?? null,
      experience: str(r.experience_level),
      goal: str(r.goal),
      language: r.language_confirmed ? str(r.preferred_language) : null,
      lessons_per_week: (r.lessons_per_week as number) ?? null,
      preferred_days: (r.preferred_days as string[]) ?? [],
      preferred_times: (r.preferred_times as string[]) ?? [],
      preferred_slots: prefs,
      test_date: testDate,
      test_status: (str(r.test_status) as LearnerDTO['test_status']) ?? (testDate ? 'booked' : null),
      days_to_test: days,
      priority: priorityFor(days),
      stage: stageFor(completed, upcoming.length),
      reviewed_at: str(r.reviewed_at),
      attention_note: str(r.attention_note),
      attention_at: str(r.attention_at),
      window_open: windows.has(r.contact_id as string),
      upcoming,
    });
  }
  return out;
}

export async function loadLearnersByIds(
  db: SupabaseClient,
  accountId: string,
  ids: string[],
  tz: string,
  now: Date,
): Promise<Map<string, LearnerDTO>> {
  if (!ids.length) return new Map();
  const { data, error } = await db
    .from('learners')
    .select(LEARNER_COLUMNS)
    .eq('account_id', accountId)
    .in('id', ids);
  if (error) throw error;
  return buildLearners(db, accountId, (data ?? []) as unknown as Row[], tz, now);
}

// -------------------------------------------------------
// Lessons as "active items" (lesson + learner + reminders)
// -------------------------------------------------------

async function buildItems(
  db: SupabaseClient,
  accountId: string,
  lessonRows: Row[],
  tz: string,
  now: Date,
): Promise<ActiveItemDTO[]> {
  if (!lessonRows.length) return [];
  const learnerIds = [...new Set(lessonRows.map((l) => l.learner_id as string))];
  const learners = await loadLearnersByIds(db, accountId, learnerIds, tz, now);

  const { data: reminders } = await db
    .from('lesson_reminders')
    .select('*')
    .in('lesson_id', lessonRows.map((l) => l.id as string))
    .neq('status', 'cancelled')
    .order('scheduled_at', { ascending: true });
  const remindersByLesson = new Map<string, ReminderDTO[]>();
  for (const r of (reminders ?? []) as Row[]) {
    const k = r.lesson_id as string;
    if (!remindersByLesson.has(k)) remindersByLesson.set(k, []);
    remindersByLesson.get(k)!.push(toReminderDTO(r));
  }

  // Class number: lessons done before + active lessons before this one + 1
  const { data: history } = await db
    .from('lessons')
    .select('id, learner_id, starts_at, status, lesson_type')
    .eq('account_id', accountId)
    .in('learner_id', learnerIds)
    .in('status', [...ACTIVE_STATUSES, 'completed']);
  const hist = (history ?? []) as Row[];

  const items: ActiveItemDTO[] = [];
  for (const l of lessonRows) {
    const learner = learners.get(l.learner_id as string);
    if (!learner) continue;
    const startMs = Date.parse(l.starts_at as string);
    const before = hist.filter(
      (h) =>
        h.learner_id === l.learner_id &&
        h.id !== l.id &&
        h.lesson_type !== 'mock_test' &&
        Date.parse(h.starts_at as string) < startMs,
    );
    // Lessons done before the system knew about them (lessons_completed set by hand)
    const completedInDb = hist.filter(
      (h) => h.learner_id === l.learner_id && h.status === 'completed' && h.lesson_type !== 'mock_test',
    ).length;
    const priorOffset = Math.max(0, learner.stage.completed - completedInDb);
    const classNo = priorOffset + before.length + 1;
    const next = learner.upcoming.find((u) => Date.parse(u.starts_at) > startMs && u.id !== l.id) ?? null;
    items.push({
      lesson: { ...toLessonBrief(l), class_no: Math.max(1, classNo) },
      learner,
      reminders: remindersByLesson.get(l.id as string) ?? [],
      next_booked: next,
    });
  }
  return items;
}

// -------------------------------------------------------
// Board (both tabs)
// -------------------------------------------------------

export interface BoardWindows {
  /** First day of the prospects' 7-day window (default: 6 days ago). */
  prospectFrom?: string | null;
  /** First day of the active learners' 7-day window (default: today). */
  activeFrom?: string | null;
}

/** How far back the arrows can go. */
const MAX_LOOKBACK_DAYS = 365;

export async function loadBoard(
  db: SupabaseClient,
  accountId: string,
  now = new Date(),
  windows: BoardWindows = {},
): Promise<BoardDTO> {
  const config: DrivingSchoolConfig = await loadSchoolConfig(db, accountId);
  const tz = config.school_timezone || 'Europe/London';
  const today = localDate(now, tz);
  const earliest = addDays(today, -MAX_LOOKBACK_DAYS);
  const clampDate = (d: string, lo: string, hi: string) => (d < lo ? lo : d > hi ? hi : d);

  const instructors = await loadInstructors(db, accountId);

  // Prospects: everyone who got in touch in the last 7 days. A learner is
  // listed on each day they first contacted us, typed a message, or were
  // flagged for the instructor (e.g. tapped "Reschedule"). Learners are
  // matched by phone and reused, so a returning learner's created_at can be
  // weeks old — their messages are what put them on today's list.
  // (The arrows move the 7-day window; it can't run past today.)
  const prospectFrom = clampDate(
    windows.prospectFrom ?? addDays(today, -(PROSPECT_DAYS - 1)),
    earliest,
    addDays(today, -(PROSPECT_DAYS - 1)),
  );
  const prospectEnd = addDays(prospectFrom, PROSPECT_DAYS); // exclusive
  const fromIso = new Date(localToMs(prospectFrom, '00:00', tz)).toISOString();
  const endIso = new Date(localToMs(prospectEnd, '00:00', tz)).toISOString();
  const touches = await loadInboundTouches(db, accountId, fromIso, endIso);

  const rowsById = new Map<string, Row>();
  const addRows = (list: unknown) => {
    for (const r of (list ?? []) as Row[]) rowsById.set(r.id as string, r);
  };
  const [{ data: newRows, error: nErr }, { data: flaggedRows, error: fErr }] = await Promise.all([
    db.from('learners').select(LEARNER_COLUMNS).eq('account_id', accountId).gte('created_at', fromIso).lt('created_at', endIso).limit(PAGE),
    db.from('learners').select(LEARNER_COLUMNS).eq('account_id', accountId).gte('attention_at', fromIso).lt('attention_at', endIso).limit(PAGE),
  ]);
  if (nErr) throw nErr;
  if (fErr) throw fErr;
  addRows(newRows);
  addRows(flaggedRows);
  for (const ids of chunks([...touches.keys()])) {
    const { data, error } = await db
      .from('learners')
      .select(LEARNER_COLUMNS)
      .eq('account_id', accountId)
      .in('contact_id', ids);
    if (error) throw error;
    addRows(data);
  }

  const prospectsMap = await buildLearners(db, accountId, [...rowsById.values()], tz, now);
  const fromMs = Date.parse(fromIso);
  const endMs = Date.parse(endIso);
  const prospects: LearnerDTO[] = [];
  for (const p of prospectsMap.values()) {
    const row = rowsById.get(p.id)!;
    const stamps = [
      row.created_at as string,
      ...(str(row.attention_at) ? [row.attention_at as string] : []),
      ...(touches.get(row.contact_id as string) ?? []),
    ]
      .filter((s) => s && Date.parse(s) >= fromMs && Date.parse(s) < endMs)
      .sort((a, b) => Date.parse(b) - Date.parse(a));
    if (!stamps.length) continue;
    const days = [...new Set(stamps.map((s) => localDate(s, tz)))];
    prospects.push({ ...p, contacted_at: stamps[0], contacted_date: days[0], contacted_dates: days });
  }
  prospects.sort((a, b) => Date.parse(b.contacted_at) - Date.parse(a.contacted_at));

  // Active: lessons in a 7-day window (default: today and the next 6 days),
  // including ones already finished (shown with a "Class finished" mark).
  const activeFrom = clampDate(windows.activeFrom ?? today, earliest, addDays(today, MAX_LOOKBACK_DAYS));
  const activeTo = addDays(activeFrom, ACTIVE_DAYS);
  const { data: lessonRows, error: aErr } = await db
    .from('lessons')
    .select(LESSON_SELECT)
    .eq('account_id', accountId)
    .in('status', [...ACTIVE_STATUSES, 'completed', 'no_show']) // finished classes stay in the list, marked
    .gte('starts_at', new Date(localToMs(activeFrom, '00:00', tz)).toISOString())
    .lt('starts_at', new Date(localToMs(activeTo, '00:00', tz)).toISOString())
    .order('starts_at', { ascending: true })
    .limit(500);
  if (aErr) throw aErr;
  const active = await buildItems(db, accountId, (lessonRows ?? []) as Row[], tz, now);

  return {
    now: now.toISOString(),
    today,
    timezone: tz,
    school_name: config.school_name,
    booking_system: (config.booking_system ?? 'agent') as BookingSystem,
    demo_mode: !!config.demo_mode,
    agent_enabled: !!config.agent_enabled,
    default_lesson_minutes: config.default_lesson_minutes || 60,
    instructors: instructors.map(toInstructorDTO),
    prospect_from: prospectFrom,
    active_from: activeFrom,
    prospects,
    prospect_days: countByDay(prospects.flatMap((p) => p.contacted_dates), prospectFrom, PROSPECT_DAYS),
    active,
    active_days: countByDay(active.map((a) => localDate(a.lesson.starts_at, tz)), activeFrom, ACTIVE_DAYS),
  };
}

export function toInstructorDTO(i: InstructorRow): InstructorDTO {
  return { id: i.id, name: i.full_name, transmission: i.transmission_type };
}

// -------------------------------------------------------
// Calendar (one day, plus counts for the date strip)
// -------------------------------------------------------

export async function loadCalendar(
  db: SupabaseClient,
  accountId: string,
  date: string,
  from: string,
  to: string,
  now = new Date(),
): Promise<CalendarDTO> {
  const config = await loadSchoolConfig(db, accountId);
  const tz = config.school_timezone || 'Europe/London';
  const instructors = await loadInstructors(db, accountId);

  // Each instructor's plan for every day on the strip (and the picked day)
  const lo = date < from ? date : from;
  const hi = date > to ? date : to;
  const allPlans = await Promise.all(instructors.map((i) => loadPlans(db, accountId, i, lo, hi)));
  const withPlans = instructors.map((i, n) => {
    const usual = i.default_hours?.[weekdayKey(date)] ?? null;
    return {
      ...toInstructorDTO(i),
      plan: allPlans[n][date],
      normal: usual ? { start: usual.start.slice(0, 5), end: usual.end.slice(0, 5) } : null,
    };
  });
  const markFor = (d: string): DayMark => {
    const plans = allPlans.map((p) => p[d]).filter(Boolean);
    if (plans.length && plans.every((p) => !p.open)) return 'off';
    return plans.some((p) => p.custom) ? 'changed' : 'normal';
  };

  // Counts for the strip
  const { data: stripRows } = await db
    .from('lessons')
    .select('starts_at')
    .eq('account_id', accountId)
    .in('status', [...ACTIVE_STATUSES, 'completed', 'no_show'])
    .gte('starts_at', new Date(localToMs(from, '00:00', tz)).toISOString())
    .lt('starts_at', new Date(localToMs(addDays(to, 1), '00:00', tz)).toISOString())
    .limit(2000);
  const days = countByDay(
    ((stripRows ?? []) as Row[]).map((r) => localDate(r.starts_at as string, tz)),
    from,
    daysBetween(from, to) + 1,
  ).map((d) => ({ ...d, mark: markFor(d.date) }));

  // The day's lessons
  const { data: dayRows, error } = await db
    .from('lessons')
    .select(LESSON_SELECT)
    .eq('account_id', accountId)
    .in('status', [...ACTIVE_STATUSES, 'completed', 'no_show'])
    .gte('starts_at', new Date(localToMs(date, '00:00', tz)).toISOString())
    .lt('starts_at', new Date(localToMs(addDays(date, 1), '00:00', tz)).toISOString())
    .order('starts_at', { ascending: true });
  if (error) throw error;
  const items = await buildItems(db, accountId, (dayRows ?? []) as Row[], tz, now);

  return { date, today: localDate(now, tz), timezone: tz, days, instructors: withPlans, items };
}
