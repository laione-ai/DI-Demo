// Reports — AI booking: the learner's preferred dates/times checked against the instructor's diary
import { NextResponse } from 'next/server';
import { suggestForLearner, ReportsError } from '@/lib/driving/reports/actions';
import { reportsContext, reportsError, readJson } from '@/lib/driving/reports/route-helpers';

export async function POST(request: Request) {
  try {
    const { db, accountId } = await reportsContext('agent');
    const body = await readJson(request);
    if (typeof body.learner_id !== 'string') throw new ReportsError('learner_id is required');
    const result = await suggestForLearner(db, accountId, body.learner_id, {
      instructorId: typeof body.instructor_id === 'string' ? body.instructor_id : null,
      durationMinutes: typeof body.duration_minutes === 'number' ? body.duration_minutes : null,
    });
    return NextResponse.json(result);
  } catch (err) {
    return reportsError(err);
  }
}
