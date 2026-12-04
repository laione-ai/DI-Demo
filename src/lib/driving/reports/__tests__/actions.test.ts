import { describe, it, expect } from 'vitest';
import { makeFakeDb } from './fake-db';
import {
  bookLesson,
  cancelLesson,
  checkBooking,
  setReminders,
  setReviewed,
  suggestForLearner,
  sendLearnerMessage,
  explainSendError,
  setAvailability,
  setLessonFinished,
  ReportsError,
} from '../actions';
import { loadBoard, loadCalendar } from '../data';
import { addDays, localDate, localToMs } from '../logic';

const TZ = 'Europe/London';
const ACC = 'acc';
const today = localDate(Date.now(), TZ);
// A weekday a few days ahead, so working hours apply (Mon–Fri 09–19)
let day = addDays(today, 3);
while ([0, 6].includes(new Date(day + 'T12:00:00Z').getUTCDay())) day = addDays(day, 1);
const at = (t: string, d = day) => new Date(localToMs(d, t, TZ)).toISOString();
const weekdays = { start: '09:00', end: '19:00' };

function setup() {
  return makeFakeDb({
    driving_school_config: [{ id: 'cfg', account_id: ACC, user_id: 'owner', school_name: 'LessonDesk', school_timezone: TZ, default_lesson_minutes: 60, demo_mode: true, agent_enabled: true, booking_system: 'instructor' }],
    instructors: [{ id: 'kev', account_id: ACC, full_name: 'Kevin', is_active: true, transmission_type: 'both', default_hours: { mon: weekdays, tue: weekdays, wed: weekdays, thu: weekdays, fri: weekdays, sat: null, sun: null }, min_notice_hours: 2 }],
    learners: [
      { id: 'amy', account_id: ACC, full_name: 'Amy Pond', phone: '+447700900001', contact_id: 'c1', created_at: new Date().toISOString(), lessons_completed: 0, preferred_slots: [{ date: day, from: '10:00', to: null, text: 'that day at 10' }], test_date: addDays(today, 9), preferred_days: [], preferred_times: [] },
      { id: 'rory', account_id: ACC, full_name: 'Rory Williams', phone: '+447700900002', contact_id: 'c2', created_at: new Date().toISOString(), lessons_completed: 3, preferred_slots: [], preferred_days: [], preferred_times: [] },
    ],
    lessons: [
      { id: 'L1', account_id: ACC, learner_id: 'rory', instructor_id: 'kev', starts_at: at('10:00'), ends_at: at('11:00'), duration_minutes: 60, status: 'confirmed', lesson_type: 'standard' },
    ],
  });
}

describe('checkBooking', () => {
  it('is free to the minute, blocks clashes, warns outside the plan', async () => {
    const db = setup();
    expect((await checkBooking(db, ACC, { instructorId: 'kev', startsAt: at('11:00'), endsAt: at('11:47') })).ok).toBe(true);
    const clash = await checkBooking(db, ACC, { instructorId: 'kev', startsAt: at('10:47'), endsAt: at('11:47') });
    expect(clash.clash?.learner_name).toBe('Rory Williams');
    const late = await checkBooking(db, ACC, { instructorId: 'kev', startsAt: at('18:30'), endsAt: at('19:30') });
    expect(late.clash).toBeNull();
    expect(late.warnings[0]).toContain('Outside working hours');
  });

  it('rejects past times and end-before-start', async () => {
    const db = setup();
    await expect(checkBooking(db, ACC, { instructorId: 'kev', startsAt: at('10:00', addDays(today, -1)), endsAt: at('11:00', addDays(today, -1)) })).rejects.toThrow('already passed');
    await expect(checkBooking(db, ACC, { instructorId: 'kev', startsAt: at('12:00'), endsAt: at('11:00') })).rejects.toThrow('end time');
  });
});

describe('bookLesson', () => {
  it('books an exact-minute lesson, confirmed, by the instructor, with chosen reminders', async () => {
    const db = setup();
    const res = await bookLesson(db, ACC, 'owner', {
      learnerId: 'amy', instructorId: 'kev', startsAt: at('11:00'), endsAt: at('11:47'), lessonType: 'first_lesson', reminders: ['day_before', 'two_hours'], notify: true,
    });
    expect(res.lesson.duration_minutes).toBe(47);
    expect(res.notification).toMatchObject({ attempted: true, sent: true, demo: true });
    const row = db.tables.lessons.find((l) => l.id === res.lesson.id)!;
    expect(row).toMatchObject({ status: 'confirmed', booked_via: 'instructor', learner_id: 'amy' });
    const rems = db.tables.lesson_reminders.filter((r) => r.lesson_id === res.lesson.id);
    expect(rems.map((r) => r.reminder_key).sort()).toEqual(['day_before', 'two_hours']);
    expect(rems.every((r) => r.reminder_type === 'custom' && r.status === 'pending')).toBe(true);
  });

  it('refuses a clash and asks for confirmation on warnings (force books it)', async () => {
    const db = setup();
    await expect(bookLesson(db, ACC, 'owner', { learnerId: 'amy', instructorId: 'kev', startsAt: at('10:30'), endsAt: at('11:30') })).rejects.toMatchObject({ code: 'clash', status: 409 });
    await expect(bookLesson(db, ACC, 'owner', { learnerId: 'amy', instructorId: 'kev', startsAt: at('19:00'), endsAt: at('20:00') })).rejects.toMatchObject({ code: 'warnings' });
    const forced = await bookLesson(db, ACC, 'owner', { learnerId: 'amy', instructorId: 'kev', startsAt: at('19:00'), endsAt: at('20:00'), force: true, notify: false });
    expect(forced.notification.attempted).toBe(false);
  });

  it('reschedules to an overlapping time: frees the old slot first, links the new lesson', async () => {
    const db = setup();
    const res = await bookLesson(db, ACC, 'owner', { learnerId: 'rory', instructorId: 'kev', startsAt: at('10:30'), endsAt: at('11:30'), rescheduleOf: 'L1' });
    expect(db.tables.lessons.find((l) => l.id === 'L1')!.status).toBe('rescheduled');
    expect(db.tables.lessons.find((l) => l.id === res.lesson.id)).toMatchObject({ rescheduled_from_id: 'L1', status: 'confirmed', lesson_type: 'standard' });
    expect(db.tables.lesson_audit.some((a) => a.action === 'rescheduled_by_instructor')).toBe(true);
  });

  it('puts the old lesson back if the new time was taken in the meantime', async () => {
    const db = setup();
    // Someone else grabs 15:00 directly in the database (not visible to the pre-check)
    db.tables.lessons.push({ id: 'X', account_id: 'other', learner_id: 'z', instructor_id: 'kev', starts_at: at('15:00'), ends_at: at('16:00'), status: 'confirmed' });
    await expect(bookLesson(db, ACC, 'owner', { learnerId: 'rory', instructorId: 'kev', startsAt: at('15:00'), endsAt: at('16:00'), rescheduleOf: 'L1' })).rejects.toMatchObject({ code: 'clash' });
    expect(db.tables.lessons.find((l) => l.id === 'L1')!.status).toBe('confirmed');
  });

  it("won't move another learner's lesson", async () => {
    const db = setup();
    await expect(bookLesson(db, ACC, 'owner', { learnerId: 'amy', instructorId: 'kev', startsAt: at('14:00'), endsAt: at('15:00'), rescheduleOf: 'L1' })).rejects.toBeInstanceOf(ReportsError);
  });
});

describe('cancel, reminders, review, message', () => {
  it('cancels and notifies', async () => {
    const db = setup();
    const res = await cancelLesson(db, ACC, 'owner', 'L1', { reason: 'Car in the garage' });
    expect(db.tables.lessons.find((l) => l.id === 'L1')!.status).toBe('cancelled');
    expect(res.notification.sent).toBe(true);
  });

  it('sets reminders exactly to the chosen ones', async () => {
    const db = setup();
    await setReminders(db, ACC, 'L1', ['day_before', 'morning']);
    await setReminders(db, ACC, 'L1', ['morning', 'two_hours']);
    const live = db.tables.lesson_reminders.filter((r) => r.lesson_id === 'L1' && r.status === 'pending').map((r) => r.reminder_key).sort();
    expect(live).toEqual(['morning', 'two_hours']);
    // Re-adding a cancelled one reuses its row (unique lesson/type/sequence)
    await setReminders(db, ACC, 'L1', ['day_before']);
    expect(db.tables.lesson_reminders.filter((r) => r.lesson_id === 'L1' && r.reminder_key === 'day_before')).toHaveLength(1);
  });

  it('review completed sets the flag and clears an agent note; can be undone', async () => {
    const db = setup();
    db.tables.learners[0].attention_note = 'wants to move a lesson';
    await setReviewed(db, ACC, 'owner', 'amy', true);
    expect(db.tables.learners[0]).toMatchObject({ reviewed_by: 'owner', attention_note: null });
    expect(db.tables.learners[0].reviewed_at).toBeTruthy();
    await setReviewed(db, ACC, 'owner', 'amy', false);
    expect(db.tables.learners[0].reviewed_at).toBeNull();
  });

  it('messages go out (demo mode) and empty ones are refused', async () => {
    const db = setup();
    expect((await sendLearnerMessage(db, ACC, 'amy', 'Hi Amy!')).notification.sent).toBe(true);
    await expect(sendLearnerMessage(db, ACC, 'amy', '   ')).rejects.toThrow('Write a message');
  });

  it('explains the WhatsApp 24-hour rule in plain words', () => {
    expect(explainSendError('(#131047) Re-engagement message')).toContain('24 hours');
  });
});

describe('suggestForLearner + board', () => {
  it('checks the learner\'s preferred time against the real diary', async () => {
    const db = setup();
    const s = await suggestForLearner(db, ACC, 'amy');
    expect(s.instructor_name).toBe('Kevin');
    expect(s.priority).toBe('High');
    expect(s.checks[0].status).toBe('unavailable'); // Rory has 10:00
    expect(s.checks[0].reason).toContain('Rory Williams');
    expect(s.options.length).toBeGreaterThanOrEqual(3);
  });

  it('board lists prospects with stage/priority and active lessons with class numbers', async () => {
    const db = setup();
    const b = await loadBoard(db, ACC);
    expect(b.booking_system).toBe('instructor');
    const amy = b.prospects.find((p) => p.id === 'amy')!;
    expect(amy).toMatchObject({ priority: 'High', stage: { label: 'Enquiry only' } });
    expect(amy.preferred_slots).toHaveLength(1);
    const rory = b.active.find((a) => a.learner.id === 'rory');
    if (rory) expect(rory.lesson.class_no).toBe(4); // 3 done before + this one
  });

  it('lists a returning learner on each day they wrote; button taps and other accounts do not count', async () => {
    const db = setup();
    const longAgo = at('12:00', addDays(today, -30));
    const twoDaysAgo = at('12:00', addDays(today, -2));
    const nowIso = new Date().toISOString();
    const learner = (id: string, contact: string, extra: Record<string, unknown> = {}) => ({
      id, account_id: ACC, full_name: id, phone: `+44${id}`, contact_id: contact, created_at: longAgo,
      lessons_completed: 0, preferred_slots: [], preferred_days: [], preferred_times: [], ...extra,
    });
    db.tables.learners.push(
      learner('harsha', 'c-harsha'), // first contact a month ago, typed again today and 2 days ago
      learner('tapper', 'c-tap'), // only tapped "Confirm" on a reminder today
      learner('flagged', 'c-flag', { attention_at: nowIso }), // tapped "Reschedule" / agent left a note
      learner('quiet', 'c-quiet'), // last wrote 10 days ago
      { ...learner('elsewhere', 'c-else'), account_id: 'other-account' },
    );
    db.tables.conversations.push(
      { id: 'cv-harsha', account_id: ACC, contact_id: 'c-harsha', last_message_at: nowIso },
      { id: 'cv-tap', account_id: ACC, contact_id: 'c-tap', last_message_at: nowIso },
      { id: 'cv-quiet', account_id: ACC, contact_id: 'c-quiet', last_message_at: at('12:00', addDays(today, -10)) },
      { id: 'cv-else', account_id: 'other-account', contact_id: 'c-else', last_message_at: nowIso },
    );
    db.tables.messages.push(
      { id: 'm1', conversation_id: 'cv-harsha', sender_type: 'customer', created_at: nowIso, interactive_reply_id: null },
      { id: 'm2', conversation_id: 'cv-harsha', sender_type: 'bot', created_at: nowIso, interactive_reply_id: null },
      { id: 'm3', conversation_id: 'cv-harsha', sender_type: 'customer', created_at: twoDaysAgo, interactive_reply_id: null },
      { id: 'm4', conversation_id: 'cv-tap', sender_type: 'customer', created_at: nowIso, interactive_reply_id: 'confirm_L1' },
      { id: 'm5', conversation_id: 'cv-quiet', sender_type: 'customer', created_at: at('12:00', addDays(today, -10)), interactive_reply_id: null },
      { id: 'm6', conversation_id: 'cv-else', sender_type: 'customer', created_at: nowIso, interactive_reply_id: null },
    );

    const b = await loadBoard(db, ACC);
    const ids = b.prospects.map((p) => p.id);
    const harsha = b.prospects.find((p) => p.id === 'harsha')!;
    expect(harsha.contacted_dates).toEqual([today, addDays(today, -2)]);
    expect(harsha.contacted_date).toBe(today);
    expect(ids).toContain('flagged');
    expect(ids).not.toContain('tapper');
    expect(ids).not.toContain('quiet');
    expect(ids).not.toContain('elsewhere');
    // today: amy + rory (new) + harsha + flagged; two days ago: harsha
    expect(b.prospect_days.find((d) => d.date === today)?.count).toBe(4);
    expect(b.prospect_days.find((d) => d.date === addDays(today, -2))?.count).toBe(1);
  });
});

describe('setAvailability (the instructor sets their hours in the diary)', () => {
  it('a day off with a lesson booked asks first, then saves with force; diary and AI booking respect it', async () => {
    const db = setup();
    const off = { instructor_id: 'kev', from: day, mode: 'off' as const, note: 'Holiday' };
    await expect(setAvailability(db, ACC, off)).rejects.toMatchObject({ status: 409, code: 'conflicts' });
    try {
      await setAvailability(db, ACC, off);
    } catch (e) {
      const conflicts = (e as ReportsError).extra.conflicts as Array<{ learner_name: string; problem: string }>;
      expect(conflicts[0]).toMatchObject({ learner_name: 'Rory Williams' });
      expect(conflicts[0].problem).toContain('Holiday');
    }
    expect(db.tables.instructor_availability).toHaveLength(0); // nothing saved yet

    const res = await setAvailability(db, ACC, { ...off, force: true });
    expect(res).toMatchObject({ days: 1, from: day, to: day });
    expect(db.tables.instructor_availability[0]).toMatchObject({ available_date: day, start_time: null, end_time: null, reason: 'Holiday' });
    expect(db.tables.lessons.find((l) => l.id === 'L1')!.status).toBe('confirmed'); // lessons are never cancelled for you

    const cal = await loadCalendar(db, ACC, day, addDays(day, -1), addDays(day, 1));
    expect(cal.instructors[0].plan).toMatchObject({ open: false, custom: true, reason: 'Holiday' });
    expect(cal.instructors[0].normal).toEqual({ start: '09:00', end: '19:00' });
    expect(cal.days.find((d) => d.date === day)?.mark).toBe('off');

    const s = await suggestForLearner(db, ACC, 'amy');
    expect(s.checks[0].reason).toContain('Holiday');
    expect(s.options.every((o) => localDate(o.start, TZ) !== day)).toBe(true);
  });

  it('times you can\'t do on a normal day are avoided; back to normal removes the change', async () => {
    const db = setup();
    await setAvailability(db, ACC, { instructor_id: 'kev', from: day, mode: 'normal', blocks: [{ start: '14:00', end: '15:30' }], note: 'Dentist' });
    expect(db.tables.instructor_availability[0]).toMatchObject({ start_time: '09:00', end_time: '19:00', reason: 'Dentist' });
    const check = await checkBooking(db, ACC, { instructorId: 'kev', startsAt: at('14:30'), endsAt: at('15:30') });
    expect(check.warnings.join(' ')).toContain('not available');

    await setAvailability(db, ACC, { instructor_id: 'kev', from: day, mode: 'normal' });
    expect(db.tables.instructor_availability).toHaveLength(0);
  });

  it('sets a run of days in one go (different hours), and refuses days that have gone', async () => {
    const db = setup();
    const from = addDays(day, 7);
    const res = await setAvailability(db, ACC, { instructor_id: 'kev', from, to: addDays(from, 4), mode: 'custom', start: '12:00', end: '20:00' });
    expect(res.days).toBe(5);
    expect(db.tables.instructor_availability).toHaveLength(5);
    // saving again replaces rather than duplicating
    await setAvailability(db, ACC, { instructor_id: 'kev', from, to: addDays(from, 4), mode: 'custom', start: '10:00', end: '16:00' });
    expect(db.tables.instructor_availability).toHaveLength(5);
    expect(db.tables.instructor_availability.every((r) => r.start_time === '10:00')).toBe(true);

    await expect(setAvailability(db, ACC, { instructor_id: 'kev', from: addDays(today, -1), mode: 'off' })).rejects.toMatchObject({ code: 'past' });
    await expect(setAvailability(db, ACC, { instructor_id: 'kev', from: day, mode: 'custom', start: '18:00', end: '09:00' })).rejects.toThrow('after the start');
    await expect(setAvailability(db, ACC, { instructor_id: 'nobody', from: day, mode: 'off' })).rejects.toMatchObject({ status: 404 });
  });
});

describe('loadBoard windows (the arrows on the 7-day strip)', () => {
  it('defaults to the last 7 days / next 7 days and can look back or ahead', async () => {
    const db = setup();
    const b = await loadBoard(db, ACC);
    expect(b.prospect_from).toBe(addDays(today, -6));
    expect(b.active_from).toBe(today);

    // a lesson that already happened shows when looking back
    db.tables.lessons.push({ id: 'Lold', account_id: ACC, learner_id: 'rory', instructor_id: 'kev', starts_at: at('10:00', addDays(today, -4)), ends_at: at('11:00', addDays(today, -4)), duration_minutes: 60, status: 'completed', lesson_type: 'standard' });
    const back = await loadBoard(db, ACC, new Date(), { activeFrom: addDays(today, -7) });
    expect(back.active_from).toBe(addDays(today, -7));
    expect(back.active.map((a) => a.lesson.id)).toContain('Lold');
    expect(back.active_days).toHaveLength(7);

    // prospects can't run past today; earlier windows only count that week
    const ahead = await loadBoard(db, ACC, new Date(), { prospectFrom: addDays(today, 10) });
    expect(ahead.prospect_from).toBe(addDays(today, -6));
    const earlier = await loadBoard(db, ACC, new Date(), { prospectFrom: addDays(today, -13) });
    expect(earlier.prospect_from).toBe(addDays(today, -13));
    expect(earlier.prospects.map((p) => p.id)).not.toContain('amy'); // amy got in touch today
  });
});

describe('setLessonFinished (Class finished)', () => {
  const started = () => {
    const db = setup();
    const now = Date.now();
    db.tables.lessons.push({
      id: 'Lnow', account_id: ACC, learner_id: 'rory', instructor_id: 'kev',
      starts_at: new Date(now - 30 * 60000).toISOString(), ends_at: new Date(now + 30 * 60000).toISOString(),
      duration_minutes: 60, status: 'confirmed', lesson_type: 'standard',
    });
    db.tables.lesson_reminders.push({ id: 'R1', lesson_id: 'Lnow', status: 'pending', reminder_key: 'two_hours', scheduled_at: new Date(now + 3600000).toISOString() });
    return db;
  };

  it('ticks off a class that has started; it stays in the Active list with the same class number', async () => {
    const db = started();
    const before = (await loadBoard(db, ACC)).active.find((a) => a.lesson.id === 'Lnow')!;
    expect(before.lesson.status).toBe('confirmed');

    const res = await setLessonFinished(db, ACC, 'user_1', 'Lnow', true);
    expect(res.status).toBe('completed');
    const row = db.tables.lessons.find((l) => l.id === 'Lnow')!;
    expect(row.status).toBe('completed');
    expect(row.completed_at).toBeTruthy();
    expect(db.tables.learners.find((l) => l.id === 'rory')!.lessons_completed).toBe(4); // 3 + this one
    expect(db.tables.lesson_reminders.find((r) => r.id === 'R1')!.status).toBe('cancelled');
    expect(db.tables.lesson_audit.some((a) => a.lesson_id === 'Lnow' && a.action === 'completed_by_instructor' && a.old_status === 'confirmed')).toBe(true);

    const after = (await loadBoard(db, ACC)).active.find((a) => a.lesson.id === 'Lnow')!;
    expect(after.lesson.status).toBe('completed');
    expect(after.lesson.completed_at).toBeTruthy();
    expect(after.lesson.class_no).toBe(before.lesson.class_no);
  });

  it('clicking again undoes it, back to how it was', async () => {
    const db = started();
    await setLessonFinished(db, ACC, 'user_1', 'Lnow', true);
    const res = await setLessonFinished(db, ACC, 'user_1', 'Lnow', false);
    expect(res.status).toBe('confirmed');
    expect(db.tables.lessons.find((l) => l.id === 'Lnow')!.completed_at).toBeNull();
    expect(db.tables.learners.find((l) => l.id === 'rory')!.lessons_completed).toBe(3);
    expect(db.tables.lesson_audit.some((a) => a.lesson_id === 'Lnow' && a.action === 'completion_undone')).toBe(true);
  });

  it('can correct a no-show; mock tests do not count as lessons', async () => {
    const db = started();
    db.tables.lessons.find((l) => l.id === 'Lnow')!.status = 'no_show';
    db.tables.lessons.find((l) => l.id === 'Lnow')!.lesson_type = 'mock_test';
    await setLessonFinished(db, ACC, 'user_1', 'Lnow', true);
    expect(db.tables.lessons.find((l) => l.id === 'Lnow')!.status).toBe('completed');
    expect(db.tables.learners.find((l) => l.id === 'rory')!.lessons_completed).toBe(3);
    await setLessonFinished(db, ACC, 'user_1', 'Lnow', false);
    expect(db.tables.lessons.find((l) => l.id === 'Lnow')!.status).toBe('no_show'); // back to what it was
  });

  it('refuses a class that has not started, or one that was cancelled', async () => {
    const db = setup();
    await expect(setLessonFinished(db, ACC, 'user_1', 'L1', true)).rejects.toMatchObject({ status: 409, code: 'too_early' });
    db.tables.lessons.find((l) => l.id === 'L1')!.status = 'cancelled';
    db.tables.lessons.find((l) => l.id === 'L1')!.starts_at = new Date(Date.now() - 3600000).toISOString();
    await expect(setLessonFinished(db, ACC, 'user_1', 'L1', true)).rejects.toMatchObject({ code: 'not_finishable' });
    await expect(setLessonFinished(db, ACC, 'user_1', 'nope', true)).rejects.toMatchObject({ status: 404 });
  });
});
