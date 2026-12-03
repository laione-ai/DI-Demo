// Reports — mark a learner as reviewed (or not)
import { NextResponse } from 'next/server';
import { setReviewed, ReportsError } from '@/lib/driving/reports/actions';
import { reportsContext, reportsError, readJson } from '@/lib/driving/reports/route-helpers';

export async function POST(request: Request) {
  try {
    const { db, accountId, userId } = await reportsContext('agent');
    const b = await readJson(request);
    if (typeof b.learner_id !== 'string') throw new ReportsError('learner_id is required');
    return NextResponse.json(await setReviewed(db, accountId, userId, b.learner_id, b.reviewed !== false));
  } catch (err) {
    return reportsError(err);
  }
}
