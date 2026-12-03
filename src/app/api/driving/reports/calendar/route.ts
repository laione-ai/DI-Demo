// Reports — one day of the diary (time down, bookings across), plus day counts for the date strip
import { NextResponse } from 'next/server';
import { loadCalendar } from '@/lib/driving/reports/data';
import { addDays, daysBetween } from '@/lib/driving/reports/logic';
import { reportsContext, reportsError, isIsoDate } from '@/lib/driving/reports/route-helpers';
import { ReportsError } from '@/lib/driving/reports/actions';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const { db, accountId } = await reportsContext('viewer');
    const params = new URL(request.url).searchParams;
    const date = params.get('date');
    if (!isIsoDate(date)) throw new ReportsError('date must be YYYY-MM-DD');
    const from = isIsoDate(params.get('from')) ? params.get('from')! : addDays(date, -3);
    let to = isIsoDate(params.get('to')) ? params.get('to')! : addDays(date, 10);
    if (daysBetween(from, to) > 62) to = addDays(from, 62);
    return NextResponse.json(await loadCalendar(db, accountId, date, from, to));
  } catch (err) {
    return reportsError(err);
  }
}
