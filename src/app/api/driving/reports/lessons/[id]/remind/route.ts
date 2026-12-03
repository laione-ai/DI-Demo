// Reports — send a reminder for this lesson right now
import { NextResponse } from 'next/server';
import { sendReminderNow } from '@/lib/driving/reports/actions';
import { reportsContext, reportsError } from '@/lib/driving/reports/route-helpers';

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { db, accountId } = await reportsContext('agent');
    return NextResponse.json(await sendReminderNow(db, accountId, id));
  } catch (err) {
    return reportsError(err);
  }
}
