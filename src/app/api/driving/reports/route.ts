// Reports — everything for the two tabs (prospective + active learners)
import { NextResponse } from 'next/server';
import { loadBoard } from '@/lib/driving/reports/data';
import { reportsContext, reportsError } from '@/lib/driving/reports/route-helpers';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const { db, accountId } = await reportsContext('viewer');
    return NextResponse.json(await loadBoard(db, accountId));
  } catch (err) {
    return reportsError(err);
  }
}
