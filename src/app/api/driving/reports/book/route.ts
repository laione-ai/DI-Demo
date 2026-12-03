// Reports — book a lesson (AI pick or manual), or move an existing one; the learner is told on WhatsApp
import { NextResponse } from 'next/server';
import { bookLesson, ReportsError } from '@/lib/driving/reports/actions';
import { reportsContext, reportsError, readJson } from '@/lib/driving/reports/route-helpers';
import type { ReminderKey } from '@/lib/driving/types';

const LESSON_TYPES = ['standard', 'first_lesson', 'intensive', 'refresher', 'mock_test'];

export async function POST(request: Request) {
  try {
    const { db, accountId, userId } = await reportsContext('agent');
    const b = await readJson(request);
    for (const k of ['learner_id', 'instructor_id', 'starts_at', 'ends_at']) {
      if (typeof b[k] !== 'string') throw new ReportsError(`${k} is required`);
    }
    const lessonType = typeof b.lesson_type === 'string' && LESSON_TYPES.includes(b.lesson_type) ? b.lesson_type : undefined;
    const result = await bookLesson(db, accountId, userId, {
      learnerId: b.learner_id as string,
      instructorId: b.instructor_id as string,
      startsAt: b.starts_at as string,
      endsAt: b.ends_at as string,
      lessonType,
      notes: typeof b.notes === 'string' ? b.notes.slice(0, 1000) : null,
      reminders: Array.isArray(b.reminders) ? (b.reminders.filter((k) => typeof k === 'string') as ReminderKey[]) : [],
      notify: b.notify !== false,
      force: b.force === true,
      rescheduleOf: typeof b.reschedule_of === 'string' ? b.reschedule_of : null,
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return reportsError(err);
  }
}
