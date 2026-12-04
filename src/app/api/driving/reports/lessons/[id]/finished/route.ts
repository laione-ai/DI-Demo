// Reports — "Class finished": tick off a lesson that has happened (or undo it).
// Body: { finished: boolean }
import { NextResponse } from 'next/server';
import { setLessonFinished } from '@/lib/driving/reports/actions';
import { reportsContext, reportsError, readJson } from '@/lib/driving/reports/route-helpers';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db, accountId, userId } = await reportsContext('agent');
    const { id } = await params;
    const b = await readJson(request);
    return NextResponse.json(await setLessonFinished(db, accountId, userId, id, b.finished !== false));
  } catch (err) {
    return reportsError(err);
  }
}
