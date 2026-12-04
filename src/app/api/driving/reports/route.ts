// Reports — everything for the two tabs (prospective + active learners).
// ?pfrom=YYYY-MM-DD / ?afrom=YYYY-MM-DD move each tab's 7-day window.
import { NextResponse } from 'next/server';
import { loadBoard } from '@/lib/driving/reports/data';
import { reportsContext, reportsError, isIsoDate } from '@/lib/driving/reports/route-helpers';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const { db, accountId } = await reportsContext('viewer');
    const params = new URL(request.url).searchParams;
    const pfrom = params.get('pfrom');
    const afrom = params.get('afrom');
    return NextResponse.json(
      await loadBoard(db, accountId, new Date(), {
        prospectFrom: isIsoDate(pfrom) ? pfrom : null,
        activeFrom: isIsoDate(afrom) ? afrom : null,
      }),
    );
  } catch (err) {
    return reportsError(err);
  }
}
