// Reports — cancel a lesson; the learner is told on WhatsApp
import { NextResponse } from 'next/server';
import { cancelLesson } from '@/lib/driving/reports/actions';
import { reportsContext, reportsError } from '@/lib/driving/reports/route-helpers';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { db, accountId, userId } = await reportsContext('agent');
    const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const result = await cancelLesson(db, accountId, userId, id, {
      reason: typeof b.reason === 'string' ? b.reason.slice(0, 500) : null,
      notify: b.notify !== false,
    });
    return NextResponse.json(result);
  } catch (err) {
    return reportsError(err);
  }
}
