// ============================================================
// Reports — what the instructor can do (server only).
//
//   book / reschedule (exact start + end, to the minute)
//   check a booking before saving it (clash = blocked, outside plan = warning)
//   cancel, set reminders, send a reminder now
//   send the learner a WhatsApp message
//   mark a learner as reviewed
//   AI booking suggestions from the learner's preferred dates/times
//
// Every change that affects the learner is sent to them on WhatsApp.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import type { DrivingSchoolConfig, Lesson, LessonWithLearner, LessonReminder, ReminderKey } from '../types';
import { loadSchoolConfig, formatInSchoolTimezone } from '../config';
import { createWhatsAppService, sendLessonReminder } from '../whatsapp-service';
import { formatCalendarLinksForWhatsApp } from '../calendar';
import { countCompletedLessons, transitionLesson } from '../lesson-service';
import { cancelRemindersForLesson } from '../reminder-service';
import { REQUIRED_LESSONS_FOR_TEST } from '../agent/guards';
import {
  addDays,
  dayPlanFor,
  daysBetween,
  findClash,
  localDate,
  localToMs,
  overrideFor,
  planWarnings,
  validateDeclaration,
  type AvailabilityDeclaration,
  reminderTimeFor,
  suggestTimes,
  REMINDER_OPTIONS,
  REMINDER_SEQUENCE,
} from './logic';
import { loadBusy, loadInstructors, loadLearnersByIds, loadPlans, toLessonBrief, ACTIVE_STATUSES } from './data';
import type { AvailabilityConflictDTO, BookingCheckDTO, LessonBrief, NotifyResult, SuggestDTO } from './dto';

const MIN = 60 * 1000;

/** One row of the lesson_audit trail. */
interface AuditRow {
  lesson_id: string;
  account_id: string;
  action: string;
  old_status: string | null;
  new_status: string;
  actor: string;
  details: Record<string, unknown>;
}

const LESSON_SELECT = '*, learner:learners(*), instructor:instructors(*)';
const CHOOSABLE: ReminderKey[] = REMINDER_OPTIONS.map((o) => o.key);

export class ReportsError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code = 'invalid',
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

// -------------------------------------------------------
// WhatsApp wording
// -------------------------------------------------------

const TYPE_WORDS: Record<string, string> = {
  standard: 'driving lesson',
  first_lesson: 'first driving lesson',
  intensive: 'intensive lesson',
  refresher: 'refresher lesson',
  mock_test: 'mock test',
};

function typeWord(t: string | null | undefined): string {
  return TYPE_WORDS[t ?? 'standard'] ?? 'driving lesson';
}

function whenText(startsAt: string, endsAt: string, tz: string): string {
  const date = formatInSchoolTimezone(startsAt, tz, { weekday: 'long', day: 'numeric', month: 'long' });
  const t = (iso: string) => formatInSchoolTimezone(iso, tz, { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${date}, ${t(startsAt)}–${t(endsAt)}`;
}

function firstName(name: string | null | undefined): string {
  const n = (name ?? '').trim();
  return n && !/^\+?[\d\s\-()]+$/.test(n) ? n.split(/\s+/)[0] : 'there';
}

export function bookedMessage(lesson: Lesson, config: DrivingSchoolConfig, learnerName: string, instructorName: string): string {
  const tz = config.school_timezone || 'Europe/London';
  return (
    `Hi ${firstName(learnerName)}! Your ${typeWord(lesson.lesson_type)} with ${instructorName} is booked for ` +
    `${whenText(lesson.starts_at, lesson.ends_at, tz)} ✅\n\n` +
    formatCalendarLinksForWhatsApp(lesson, config)
  );
}

export function rescheduledMessage(
  oldLesson: { starts_at: string; ends_at: string },
  lesson: Lesson,
  config: DrivingSchoolConfig,
  learnerName: string,
  instructorName: string,
): string {
  const tz = config.school_timezone || 'Europe/London';
  return (
    `Hi ${firstName(learnerName)}, your ${typeWord(lesson.lesson_type)} has been moved.\n\n` +
    `Was: ${whenText(oldLesson.starts_at, oldLesson.ends_at, tz)}\n` +
    `Now: ${whenText(lesson.starts_at, lesson.ends_at, tz)} with ${instructorName} ✅\n\n` +
    formatCalendarLinksForWhatsApp(lesson, config)
  );
}

export function cancelledMessage(
  lesson: { starts_at: string; ends_at: string; lesson_type?: string | null },
  config: DrivingSchoolConfig,
  learnerName: string,
  instructorName: string,
  reason?: string | null,
): string {
  const tz = config.school_timezone || 'Europe/London';
  return (
    `Hi ${firstName(learnerName)}, your ${typeWord(lesson.lesson_type)} with ${instructorName} on ` +
    `${whenText(lesson.starts_at, lesson.ends_at, tz)} has been cancelled.` +
    (reason ? `\n\n${reason}` : '') +
    `\n\nJust reply here if you'd like to book another time.`
  );
}

async function notify(
  db: SupabaseClient,
  config: DrivingSchoolConfig,
  phone: string,
  text: string,
): Promise<NotifyResult> {
  const wa = createWhatsAppService(db, config.demo_mode);
  const res = await wa.sendTextMessage({ accountId: config.account_id, phone, text });
  return {
    attempted: true,
    sent: res.success,
    demo: !!config.demo_mode,
    error: res.success ? null : explainSendError(res.error),
  };
}

/** Make Meta's errors understandable for an instructor. */
export function explainSendError(err: string | undefined): string {
  const e = err ?? 'Could not send the WhatsApp message.';
  if (/24|re-?engage|131047|outside.*window|template/i.test(e)) {
    return (
      'WhatsApp only allows normal messages within 24 hours of the learner\'s last message. ' +
      'The learner has not messaged in the last 24 hours, so this needs an approved template message (send it from the Inbox).'
    );
  }
  return e;
}

const NOT_NOTIFIED: NotifyResult = { attempted: false, sent: false, demo: false, error: null };

// -------------------------------------------------------
// Loading helpers
// -------------------------------------------------------

async function getLessonFull(db: SupabaseClient, accountId: string, lessonId: string): Promise<LessonWithLearner> {
  const { data, error } = await db
    .from('lessons')
    .select(LESSON_SELECT)
    .eq('id', lessonId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new ReportsError('Lesson not found', 404, 'not_found');
  return data as LessonWithLearner;
}

async function getLearnerRow(db: SupabaseClient, accountId: string, learnerId: string) {
  const { data, error } = await db
    .from('learners')
    .select('id, full_name, phone, licence_type')
    .eq('id', learnerId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new ReportsError('Learner not found', 404, 'not_found');
  return data as { id: string; full_name: string; phone: string; licence_type: string | null };
}

// -------------------------------------------------------
// Check a booking (before saving it)
// -------------------------------------------------------

export interface BookingWindow {
  instructorId: string;
  startsAt: string;
  endsAt: string;
  learnerId?: string;
  lessonType?: string;
  /** When moving a lesson, it doesn't clash with itself. */
  rescheduleOf?: string | null;
}

export async function checkBooking(
  db: SupabaseClient,
  accountId: string,
  input: BookingWindow,
  now = Date.now(),
): Promise<BookingCheckDTO> {
  const config = await loadSchoolConfig(db, accountId);
  const tz = config.school_timezone || 'Europe/London';
  const startMs = Date.parse(input.startsAt);
  const endMs = Date.parse(input.endsAt);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) throw new ReportsError('Pick a valid date, start time and end time.');
  if (endMs <= startMs) throw new ReportsError('The end time must be after the start time.');
  if (endMs - startMs > 8 * 60 * MIN) throw new ReportsError('A lesson can be at most 8 hours long.');
  if (startMs <= now) throw new ReportsError('That time has already passed. Pick a later time.');

  const instructor = (await loadInstructors(db, accountId)).find((i) => i.id === input.instructorId);
  if (!instructor) throw new ReportsError('Instructor not found', 404, 'not_found');

  const day = localDate(startMs, tz);
  const plans = await loadPlans(db, accountId, instructor, day, day);
  const busy = await loadBusy(db, accountId, instructor.id, startMs - 24 * 60 * MIN, endMs + 24 * 60 * MIN);
  const clash = findClash(busy, startMs, endMs, input.rescheduleOf ?? null);

  const warnings = planWarnings(plans[day], startMs, endMs, tz).map((w) => `${instructor.full_name}: ${w}`);

  if (input.lessonType === 'mock_test' && input.learnerId) {
    const counts = await countCompletedLessons(db, accountId, input.learnerId);
    if (counts.totalCompleted < REQUIRED_LESSONS_FOR_TEST) {
      warnings.push(
        `School rule: ${REQUIRED_LESSONS_FOR_TEST} lessons before a test. This learner has completed ${counts.totalCompleted}.`,
      );
    }
  }

  return {
    ok: !clash && warnings.length === 0,
    clash: clash
      ? {
          learner_name: clash.learnerName ?? 'another learner',
          starts_at: new Date(clash.start).toISOString(),
          ends_at: new Date(clash.end).toISOString(),
        }
      : null,
    warnings,
  };
}

// -------------------------------------------------------
// Book a lesson (new, or moving an existing one)
// -------------------------------------------------------

export interface BookInput extends BookingWindow {
  learnerId: string;
  lessonType?: string;
  notes?: string | null;
  reminders?: ReminderKey[];
  notify?: boolean;
  /** Go ahead despite warnings (outside hours, break, day off, test rule). */
  force?: boolean;
}

export async function bookLesson(
  db: SupabaseClient,
  accountId: string,
  actorUserId: string,
  input: BookInput,
): Promise<{ lesson: LessonBrief; notification: NotifyResult; reminders_skipped: ReminderKey[] }> {
  const config = await loadSchoolConfig(db, accountId);
  const tz = config.school_timezone || 'Europe/London';
  const learner = await getLearnerRow(db, accountId, input.learnerId);

  const oldLesson = input.rescheduleOf ? await getLessonFull(db, accountId, input.rescheduleOf) : null;
  if (oldLesson) {
    if (oldLesson.learner_id !== learner.id) throw new ReportsError('That lesson belongs to a different learner.');
    if (!(ACTIVE_STATUSES as readonly string[]).includes(oldLesson.status)) {
      throw new ReportsError(`This lesson is ${oldLesson.status.replace(/_/g, ' ')} and can't be moved.`);
    }
  }

  const check = await checkBooking(db, accountId, input);
  if (check.clash) {
    throw new ReportsError(
      `This clashes with ${check.clash.learner_name}, ${formatInSchoolTimezone(check.clash.starts_at, tz, { hour: '2-digit', minute: '2-digit', hour12: false })}–${formatInSchoolTimezone(check.clash.ends_at, tz, { hour: '2-digit', minute: '2-digit', hour12: false })}.`,
      409,
      'clash',
      { clash: check.clash },
    );
  }
  if (check.warnings.length && !input.force) {
    throw new ReportsError('Please confirm', 409, 'warnings', { warnings: check.warnings });
  }

  const startMs = Date.parse(input.startsAt);
  const endMs = Date.parse(input.endsAt);
  const lessonType = input.lessonType || oldLesson?.lesson_type || 'standard';

  // Free the old slot first, so a lesson can be moved to an overlapping time
  if (oldLesson) {
    const { error } = await db
      .from('lessons')
      .update({ status: 'rescheduled', updated_at: new Date().toISOString() })
      .eq('id', oldLesson.id)
      .eq('account_id', accountId);
    if (error) throw error;
  }

  const { data: inserted, error: insErr } = await db
    .from('lessons')
    .insert({
      account_id: accountId,
      user_id: actorUserId,
      learner_id: learner.id,
      instructor_id: input.instructorId,
      starts_at: new Date(startMs).toISOString(),
      ends_at: new Date(endMs).toISOString(),
      duration_minutes: Math.round((endMs - startMs) / MIN),
      lesson_type: lessonType,
      notes: input.notes ?? oldLesson?.notes ?? null,
      status: 'confirmed',
      confirmed_at: new Date().toISOString(),
      booked_via: 'instructor',
      rescheduled_from_id: oldLesson?.id ?? null,
    })
    .select(LESSON_SELECT)
    .single();

  if (insErr || !inserted) {
    if (oldLesson) {
      // Put the original lesson back the way it was
      await db.from('lessons').update({ status: oldLesson.status }).eq('id', oldLesson.id);
    }
    if (insErr?.code === '23P01') {
      throw new ReportsError('Someone else just booked that time. Pick another time.', 409, 'clash');
    }
    throw insErr ?? new Error('Failed to book the lesson');
  }
  const lesson = inserted as LessonWithLearner;

  if (oldLesson) {
    await db
      .from('lesson_reminders')
      .update({ status: 'cancelled' })
      .eq('lesson_id', oldLesson.id)
      .eq('status', 'pending');
  }

  const skipped = await scheduleChosenReminders(db, lesson, input.reminders ?? [], tz);

  const auditRows: AuditRow[] = [];
  if (oldLesson) {
    auditRows.push({
      lesson_id: oldLesson.id,
      account_id: accountId,
      action: 'rescheduled_by_instructor',
      old_status: oldLesson.status,
      new_status: 'rescheduled',
      actor: actorUserId,
      details: { new_lesson_id: lesson.id },
    });
  }
  auditRows.push({
    lesson_id: lesson.id,
    account_id: accountId,
    action: oldLesson ? 'created_by_reschedule' : 'created',
    old_status: null,
    new_status: 'confirmed',
    actor: actorUserId,
    details: { booked_via: 'instructor', rescheduled_from_id: oldLesson?.id ?? null, forced: !!input.force },
  });
  await db.from('lesson_audit').insert(auditRows);

  const instructorName = lesson.instructor?.full_name ?? 'your instructor';
  const notification = input.notify === false
    ? NOT_NOTIFIED
    : await notify(
        db,
        config,
        learner.phone,
        oldLesson
          ? rescheduledMessage(oldLesson, lesson, config, learner.full_name, instructorName)
          : bookedMessage(lesson, config, learner.full_name, instructorName),
      );

  return { lesson: toLessonBrief(lesson as unknown as Record<string, unknown>), notification, reminders_skipped: skipped };
}

// -------------------------------------------------------
// Cancel
// -------------------------------------------------------

export async function cancelLesson(
  db: SupabaseClient,
  accountId: string,
  actorUserId: string,
  lessonId: string,
  opts: { reason?: string | null; notify?: boolean } = {},
): Promise<{ notification: NotifyResult }> {
  const config = await loadSchoolConfig(db, accountId);
  const lesson = await getLessonFull(db, accountId, lessonId);
  await transitionLesson(db, accountId, lessonId, 'cancelled', actorUserId, {
    reason: opts.reason || 'Cancelled by instructor',
    cancelled_via: 'reports',
  });
  const notification = opts.notify === false || !lesson.learner
    ? NOT_NOTIFIED
    : await notify(
        db,
        config,
        lesson.learner.phone,
        cancelledMessage(lesson, config, lesson.learner.full_name, lesson.instructor?.full_name ?? 'your instructor', opts.reason),
      );
  return { notification };
}

// -------------------------------------------------------
// Reminders
// -------------------------------------------------------

async function scheduleChosenReminders(
  db: SupabaseClient,
  lesson: Lesson,
  keys: ReminderKey[],
  tz: string,
): Promise<ReminderKey[]> {
  const skipped: ReminderKey[] = [];
  const rows = [];
  for (const key of keys.filter((k) => CHOOSABLE.includes(k))) {
    const at = reminderTimeFor(key, lesson.starts_at, tz);
    if (Date.parse(at) <= Date.now() + 30 * 1000) {
      skipped.push(key);
      continue;
    }
    rows.push({
      lesson_id: lesson.id,
      account_id: lesson.account_id,
      reminder_type: 'custom',
      reminder_key: key,
      status: 'pending',
      scheduled_at: at,
      sequence_number: REMINDER_SEQUENCE[key],
      sent_at: null,
      error_message: null,
    });
  }
  if (rows.length) {
    const { error } = await db
      .from('lesson_reminders')
      .upsert(rows, { onConflict: 'lesson_id,reminder_type,sequence_number' });
    if (error) throw error;
  }
  return skipped;
}

/** Make the lesson's chosen reminders exactly `keys` (already-sent ones are kept). */
export async function setReminders(
  db: SupabaseClient,
  accountId: string,
  lessonId: string,
  keys: ReminderKey[],
): Promise<{ reminders_skipped: ReminderKey[] }> {
  const config = await loadSchoolConfig(db, accountId);
  const tz = config.school_timezone || 'Europe/London';
  const lesson = await getLessonFull(db, accountId, lessonId);
  if (!(ACTIVE_STATUSES as readonly string[]).includes(lesson.status)) {
    throw new ReportsError('Reminders can only be set for upcoming lessons.');
  }

  const { data: existing, error } = await db
    .from('lesson_reminders')
    .select('id, reminder_key, status')
    .eq('lesson_id', lessonId)
    .eq('reminder_type', 'custom');
  if (error) throw error;
  const rows = (existing ?? []) as Array<{ id: string; reminder_key: ReminderKey | null; status: string }>;

  const toCancel = rows.filter((r) => r.status === 'pending' && r.reminder_key && CHOOSABLE.includes(r.reminder_key) && !keys.includes(r.reminder_key));
  if (toCancel.length) {
    await db.from('lesson_reminders').update({ status: 'cancelled' }).in('id', toCancel.map((r) => r.id));
  }

  const alreadyOn = new Set(
    rows.filter((r) => r.status === 'pending' || r.status === 'sent' || r.status === 'delivered').map((r) => r.reminder_key),
  );
  const toAdd = keys.filter((k) => CHOOSABLE.includes(k) && !alreadyOn.has(k));
  const skipped = await scheduleChosenReminders(db, lesson, toAdd, tz);
  return { reminders_skipped: skipped };
}

/** Send a reminder right now, and record it. */
export async function sendReminderNow(
  db: SupabaseClient,
  accountId: string,
  lessonId: string,
): Promise<{ notification: NotifyResult }> {
  const config = await loadSchoolConfig(db, accountId);
  const lesson = await getLessonFull(db, accountId, lessonId);
  if (!lesson.learner) throw new ReportsError('This lesson has no learner.');
  if (!(ACTIVE_STATUSES as readonly string[]).includes(lesson.status)) {
    throw new ReportsError('Reminders can only be sent for upcoming lessons.');
  }

  const { count } = await db
    .from('lesson_reminders')
    .select('id', { count: 'exact', head: true })
    .eq('lesson_id', lessonId)
    .eq('reminder_key', 'manual');
  const sequence = REMINDER_SEQUENCE.manual + (count ?? 0);
  const nowIso = new Date().toISOString();

  const synthetic: LessonReminder = {
    id: `manual_${Date.now()}`,
    lesson_id: lesson.id,
    account_id: accountId,
    reminder_type: 'custom',
    reminder_key: 'manual',
    status: 'pending',
    scheduled_at: nowIso,
    sent_at: null,
    delivered_at: null,
    whatsapp_message_id: null,
    error_message: null,
    sequence_number: sequence,
    created_at: nowIso,
  };
  const wa = createWhatsAppService(db, config.demo_mode);
  const res = await sendLessonReminder(db, wa, lesson, synthetic, config);

  await db.from('lesson_reminders').insert({
    lesson_id: lesson.id,
    account_id: accountId,
    reminder_type: 'custom',
    reminder_key: 'manual',
    status: res.success ? 'sent' : 'failed',
    scheduled_at: nowIso,
    sent_at: res.success ? nowIso : null,
    whatsapp_message_id: res.messageId ?? null,
    error_message: res.success ? null : res.error ?? 'Send failed',
    sequence_number: sequence,
  });
  if (res.success) {
    await db
      .from('lessons')
      .update({
        status: lesson.status === 'scheduled' ? 'reminder_sent' : lesson.status,
        last_reminder_sent_at: nowIso,
        reminder_count: (lesson.reminder_count || 0) + 1,
      })
      .eq('id', lesson.id);
  }
  return {
    notification: {
      attempted: true,
      sent: res.success,
      demo: !!config.demo_mode,
      error: res.success ? null : explainSendError(res.error),
    },
  };
}

// -------------------------------------------------------
// Message, review
// -------------------------------------------------------

export async function sendLearnerMessage(
  db: SupabaseClient,
  accountId: string,
  learnerId: string,
  text: string,
): Promise<{ notification: NotifyResult }> {
  const body = text.trim();
  if (!body) throw new ReportsError('Write a message first.');
  if (body.length > 4000) throw new ReportsError('That message is too long for WhatsApp (4,000 characters max).');
  const config = await loadSchoolConfig(db, accountId);
  const learner = await getLearnerRow(db, accountId, learnerId);
  return { notification: await notify(db, config, learner.phone, body) };
}

export async function setReviewed(
  db: SupabaseClient,
  accountId: string,
  actorUserId: string,
  learnerId: string,
  reviewed: boolean,
): Promise<{ reviewed_at: string | null }> {
  await getLearnerRow(db, accountId, learnerId);
  const reviewedAt = reviewed ? new Date().toISOString() : null;
  const update: Record<string, unknown> = { reviewed_at: reviewedAt, reviewed_by: reviewed ? actorUserId : null };
  // Reviewing also means any request the agent flagged has been seen to
  if (reviewed) {
    update.attention_note = null;
    update.attention_at = null;
  }
  const { error } = await db.from('learners').update(update).eq('id', learnerId).eq('account_id', accountId);
  if (error) throw error;
  return { reviewed_at: reviewedAt };
}

// -------------------------------------------------------
// AI booking suggestions
// -------------------------------------------------------

export async function suggestForLearner(
  db: SupabaseClient,
  accountId: string,
  learnerId: string,
  opts: { instructorId?: string | null; durationMinutes?: number | null } = {},
  now = new Date(),
): Promise<SuggestDTO> {
  const config = await loadSchoolConfig(db, accountId);
  const tz = config.school_timezone || 'Europe/London';
  const learner = (await loadLearnersByIds(db, accountId, [learnerId], tz, now)).get(learnerId);
  if (!learner) throw new ReportsError('Learner not found', 404, 'not_found');

  const instructors = await loadInstructors(db, accountId);
  if (!instructors.length) throw new ReportsError('Add an instructor first (no active instructors).', 422);
  const wantsCar = learner.transmission;
  const instructor =
    instructors.find((i) => i.id === opts.instructorId) ??
    instructors.find((i) => !wantsCar || i.transmission_type === wantsCar || i.transmission_type === 'both') ??
    instructors[0];

  const duration = Math.min(480, Math.max(15, opts.durationMinutes || config.default_lesson_minutes || 60));
  const today = localDate(now, tz);
  const horizon = 21;
  const lastPrefDate = learner.preferred_slots.reduce((m, p) => (p.date > m ? p.date : m), today);
  const to = addDays(lastPrefDate > today ? lastPrefDate : today, horizon);
  const plans = await loadPlans(db, accountId, instructor, today, to);
  const busy = await loadBusy(db, accountId, instructor.id, now.getTime(), Date.parse(to + 'T23:59:59Z') + 24 * 60 * MIN);

  const result = suggestTimes({
    prefs: learner.preferred_slots,
    plans,
    busy,
    durationMin: duration,
    tz,
    today,
    nowMs: now.getTime(),
    earliestMs: now.getTime() + 60 * MIN,
    priority: learner.priority,
    preferredTimes: learner.preferred_times,
    horizonDays: horizon,
    wanted: 3,
  });

  return {
    learner_id: learner.id,
    instructor_id: instructor.id,
    instructor_name: instructor.full_name,
    duration_minutes: duration,
    priority: learner.priority,
    checks: result.checks,
    options: result.options,
  };
}

// -------------------------------------------------------
// "My availability": the instructor changes a day (or a run of days).
// Saved as instructor_availability overrides, which the diary, the
// booking checks, AI booking and the WhatsApp agent all read.
// -------------------------------------------------------

/** Longest run of days that can be set in one go. */
const MAX_AVAILABILITY_DAYS = 92;

export interface AvailabilityInput extends AvailabilityDeclaration {
  instructor_id: string;
  from: string;
  /** Last day (inclusive); defaults to `from`. */
  to?: string | null;
  /** Save even if booked lessons fall outside the new hours. */
  force?: boolean;
}

export async function setAvailability(
  db: SupabaseClient,
  accountId: string,
  input: AvailabilityInput,
  now = new Date(),
): Promise<{ days: number; from: string; to: string; conflicts: AvailabilityConflictDTO[] }> {
  const config = await loadSchoolConfig(db, accountId);
  const tz = config.school_timezone || 'Europe/London';
  const today = localDate(now, tz);

  const instructor = (await loadInstructors(db, accountId)).find((i) => i.id === input.instructor_id);
  if (!instructor) throw new ReportsError('Instructor not found.', 404, 'not_found');

  const from = input.from;
  const to = input.to || from;
  if (from < today) throw new ReportsError("Days that have already gone can't be changed.", 400, 'past');
  if (to < from) throw new ReportsError('The last day must be on or after the first day.');
  if (daysBetween(from, to) + 1 > MAX_AVAILABILITY_DAYS) {
    throw new ReportsError(`Set up to ${MAX_AVAILABILITY_DAYS} days at a time.`);
  }
  const problem = validateDeclaration(input);
  if (problem) throw new ReportsError(problem);

  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  const rows = dates.map((d) => ({ date: d, row: overrideFor(input, instructor.default_hours, d) }));

  // Booked lessons that would end up outside the new hours
  const { data: lessonRows, error: lErr } = await db
    .from('lessons')
    .select('id, starts_at, ends_at, status, learner:learners(full_name)')
    .eq('account_id', accountId)
    .eq('instructor_id', instructor.id)
    .in('status', [...ACTIVE_STATUSES])
    .gte('starts_at', new Date(localToMs(from, '00:00', tz)).toISOString())
    .lt('starts_at', new Date(localToMs(addDays(to, 1), '00:00', tz)).toISOString());
  if (lErr) throw lErr;
  const conflicts: AvailabilityConflictDTO[] = [];
  for (const l of (lessonRows ?? []) as Array<Record<string, unknown>>) {
    const startsAt = l.starts_at as string;
    const endsAt = l.ends_at as string;
    if (Date.parse(endsAt) <= now.getTime()) continue;
    const day = localDate(startsAt, tz);
    const row = rows.find((r) => r.date === day)?.row ?? undefined;
    const plan = dayPlanFor(instructor.default_hours, row, day);
    const warnings = planWarnings(plan, Date.parse(startsAt), Date.parse(endsAt), tz);
    if (warnings.length) {
      const learner = l.learner as { full_name?: string } | null;
      conflicts.push({
        lesson_id: l.id as string,
        learner_name: learner?.full_name ?? 'A learner',
        starts_at: startsAt,
        ends_at: endsAt,
        problem: warnings[0],
      });
    }
  }
  conflicts.sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
  if (conflicts.length && !input.force) {
    throw new ReportsError(
      conflicts.length === 1
        ? '1 booked lesson falls outside these hours.'
        : `${conflicts.length} booked lessons fall outside these hours.`,
      409,
      'conflicts',
      { conflicts },
    );
  }

  // Write: days back to normal lose their override; the rest are saved
  const clear = rows.filter((r) => !r.row).map((r) => r.date);
  const save = rows.filter((r) => r.row).map((r) => ({
    instructor_id: instructor.id,
    account_id: accountId,
    available_date: r.date,
    start_time: r.row!.start_time,
    end_time: r.row!.end_time,
    breaks: r.row!.breaks ?? [],
    reason: r.row!.reason ?? null,
  }));
  if (clear.length) {
    const { error } = await db
      .from('instructor_availability')
      .delete()
      .eq('instructor_id', instructor.id)
      .eq('account_id', accountId)
      .in('available_date', clear);
    if (error) throw error;
  }
  if (save.length) {
    const { error } = await db.from('instructor_availability').upsert(save, { onConflict: 'instructor_id,available_date' });
    if (error) throw error;
  }

  return { days: dates.length, from, to, conflicts };
}

// -------------------------------------------------------
// Class finished: the instructor ticks off a lesson that has happened.
// Same effect as the automatic end-of-lesson job (status 'completed', the
// learner's lessons_completed goes up for real lessons, pending reminders
// stop), so class numbers and the 5-lessons-before-a-test rule stay right.
// Clicking again undoes it.
// -------------------------------------------------------

/** Statuses a lesson can be ticked off from (a no-show can be corrected). */
const FINISHABLE = ['scheduled', 'reminder_sent', 'confirmed', 'reschedule_requested', 'no_show'];

export async function setLessonFinished(
  db: SupabaseClient,
  accountId: string,
  actorUserId: string,
  lessonId: string,
  finished: boolean,
  now = new Date(),
): Promise<{ status: string; completed_at: string | null }> {
  const { data: lesson, error } = await db
    .from('lessons')
    .select('id, learner_id, status, starts_at, lesson_type')
    .eq('id', lessonId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  if (!lesson) throw new ReportsError('Lesson not found.', 404, 'not_found');

  const countsAsLesson = lesson.lesson_type !== 'mock_test';
  const bumpCompleted = async (by: 1 | -1) => {
    if (!countsAsLesson) return;
    const { data: learner } = await db
      .from('learners')
      .select('lessons_completed')
      .eq('id', lesson.learner_id)
      .eq('account_id', accountId)
      .maybeSingle();
    await db
      .from('learners')
      .update({ lessons_completed: Math.max(0, ((learner?.lessons_completed as number) ?? 0) + by) })
      .eq('id', lesson.learner_id)
      .eq('account_id', accountId);
  };

  if (finished) {
    if (lesson.status === 'completed') return { status: 'completed', completed_at: null };
    if (!FINISHABLE.includes(lesson.status as string)) {
      throw new ReportsError('This lesson was cancelled or moved, so it can\'t be marked as finished.', 409, 'not_finishable');
    }
    if (Date.parse(lesson.starts_at as string) > now.getTime()) {
      throw new ReportsError('You can mark a class as finished once it has started.', 409, 'too_early');
    }
    const completedAt = now.toISOString();
    const { error: upErr } = await db
      .from('lessons')
      .update({ status: 'completed', completed_at: completedAt, updated_at: completedAt })
      .eq('id', lessonId)
      .eq('account_id', accountId);
    if (upErr) throw upErr;
    await cancelRemindersForLesson(db, lessonId);
    await bumpCompleted(1);
    await db.from('lesson_audit').insert({
      lesson_id: lessonId,
      account_id: accountId,
      action: 'completed_by_instructor',
      old_status: lesson.status,
      new_status: 'completed',
      actor: actorUserId,
      details: { via: 'reports' },
    });
    return { status: 'completed', completed_at: completedAt };
  }

  // Undo: back to whatever it was before it was ticked off
  if (lesson.status !== 'completed') return { status: lesson.status as string, completed_at: null };
  const { data: lastTick } = await db
    .from('lesson_audit')
    .select('old_status, created_at')
    .eq('lesson_id', lessonId)
    .eq('action', 'completed_by_instructor')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  const previous = (lastTick?.old_status as string | undefined) && FINISHABLE.includes(lastTick!.old_status as string)
    ? (lastTick!.old_status as string)
    : 'confirmed';
  const { error: undoErr } = await db
    .from('lessons')
    .update({ status: previous, completed_at: null, updated_at: now.toISOString() })
    .eq('id', lessonId)
    .eq('account_id', accountId);
  if (undoErr) throw undoErr;
  await bumpCompleted(-1);
  await db.from('lesson_audit').insert({
    lesson_id: lessonId,
    account_id: accountId,
    action: 'completion_undone',
    old_status: 'completed',
    new_status: previous,
    actor: actorUserId,
    details: { via: 'reports' },
  });
  return { status: previous, completed_at: null };
}
