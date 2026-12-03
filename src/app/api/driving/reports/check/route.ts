// Reports — check a manual booking before saving it (clashes block, out-of-plan times warn)
import { NextResponse } from 'next/server';
import { checkBooking, ReportsError } from '@/lib/driving/reports/actions';
import { reportsContext, reportsError, readJson } from '@/lib/driving/reports/route-helpers';

export async function POST(request: Request) {
  try {
    const { db, accountId } = await reportsContext('agent');
    const b = await readJson(request);
    if (typeof b.instructor_id !== 'string' || typeof b.starts_at !== 'string' || typeof b.ends_at !== 'string') {
      throw new ReportsError('instructor_id, starts_at and ends_at are required');
    }
    const result = await checkBooking(db, accountId, {
      instructorId: b.instructor_id,
      startsAt: b.starts_at,
      endsAt: b.ends_at,
      learnerId: typeof b.learner_id === 'string' ? b.learner_id : undefined,
      lessonType: typeof b.lesson_type === 'string' ? b.lesson_type : undefined,
      rescheduleOf: typeof b.reschedule_of === 'string' ? b.reschedule_of : null,
    });
    return NextResponse.json(result);
  } catch (err) {
    return reportsError(err);
  }
}
