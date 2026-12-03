// Reports — choose the booking system for this school (admins only)
//   'agent'      the WhatsApp agent books lessons itself
//   'instructor' the agent collects preferred times; the instructor books from Reports
import { NextResponse } from 'next/server';
import { ReportsError } from '@/lib/driving/reports/actions';
import { reportsContext, reportsError, readJson } from '@/lib/driving/reports/route-helpers';

export async function PUT(request: Request) {
  try {
    const { db, accountId } = await reportsContext('admin');
    const b = await readJson(request);
    if (b.booking_system !== 'agent' && b.booking_system !== 'instructor') {
      throw new ReportsError("booking_system must be 'agent' or 'instructor'");
    }
    const { data, error } = await db
      .from('driving_school_config')
      .update({ booking_system: b.booking_system, updated_at: new Date().toISOString() })
      .eq('account_id', accountId)
      .select('booking_system')
      .maybeSingle();
    if (error) throw error;
    if (!data) throw new ReportsError('Open the Appointments page once to set up the school first.', 404);
    return NextResponse.json(data);
  } catch (err) {
    return reportsError(err);
  }
}
