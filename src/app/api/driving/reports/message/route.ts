// Reports — send the learner a WhatsApp message (shows in the Inbox too)
import { NextResponse } from 'next/server';
import { sendLearnerMessage, ReportsError } from '@/lib/driving/reports/actions';
import { reportsContext, reportsError, readJson } from '@/lib/driving/reports/route-helpers';

export async function POST(request: Request) {
  try {
    const { db, accountId } = await reportsContext('agent');
    const b = await readJson(request);
    if (typeof b.learner_id !== 'string' || typeof b.text !== 'string') {
      throw new ReportsError('learner_id and text are required');
    }
    return NextResponse.json(await sendLearnerMessage(db, accountId, b.learner_id, b.text));
  } catch (err) {
    return reportsError(err);
  }
}
