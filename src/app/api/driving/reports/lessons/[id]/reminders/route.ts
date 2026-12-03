// Reports — choose a lesson's reminders (day before / morning of / 2 hours before)
import { NextResponse } from 'next/server';
import { setReminders } from '@/lib/driving/reports/actions';
import { reportsContext, reportsError, readJson } from '@/lib/driving/reports/route-helpers';
import type { ReminderKey } from '@/lib/driving/types';

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { db, accountId } = await reportsContext('agent');
    const b = await readJson(request);
    const keys = Array.isArray(b.keys) ? (b.keys.filter((k) => typeof k === 'string') as ReminderKey[]) : [];
    return NextResponse.json(await setReminders(db, accountId, id, keys));
  } catch (err) {
    return reportsError(err);
  }
}
