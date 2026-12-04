// Reports — the instructor sets their availability for a day (or a run of days):
// normal hours, not working, or different hours, plus times they can't do.
// Answers 409 'conflicts' (with the lessons) when booked lessons would fall
// outside the new hours, unless force is true.
import { NextResponse } from 'next/server';
import { setAvailability, ReportsError } from '@/lib/driving/reports/actions';
import { reportsContext, reportsError, readJson, isIsoDate } from '@/lib/driving/reports/route-helpers';
import type { AvailabilityMode } from '@/lib/driving/reports/logic';

export async function PUT(request: Request) {
  try {
    const { db, accountId } = await reportsContext('agent');
    const b = await readJson(request);
    if (typeof b.instructor_id !== 'string') throw new ReportsError('instructor_id is required');
    if (!isIsoDate(b.from as string | null)) throw new ReportsError('from must be YYYY-MM-DD');
    if (b.to != null && !isIsoDate(b.to as string)) throw new ReportsError('to must be YYYY-MM-DD');
    const blocks = Array.isArray(b.blocks)
      ? (b.blocks as Array<Record<string, unknown>>).map((x) => ({ start: String(x.start ?? ''), end: String(x.end ?? '') }))
      : [];
    const result = await setAvailability(db, accountId, {
      instructor_id: b.instructor_id,
      from: b.from as string,
      to: (b.to as string | null) ?? null,
      mode: b.mode as AvailabilityMode,
      start: typeof b.start === 'string' ? b.start : null,
      end: typeof b.end === 'string' ? b.end : null,
      blocks,
      note: typeof b.note === 'string' ? b.note : null,
      force: b.force === true,
    });
    return NextResponse.json(result);
  } catch (err) {
    return reportsError(err);
  }
}
