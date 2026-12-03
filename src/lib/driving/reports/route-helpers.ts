// ============================================================
// Reports — shared bits for the API routes.
// ============================================================

import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse, UnauthorizedError, ForbiddenError } from '@/lib/auth/account';
import type { AccountRole } from '@/lib/auth/roles';
import { drivingAdmin } from '../admin-client';
import { ReportsError } from './actions';

/**
 * Signed-in member of an account with at least `min` role.
 * Reads use 'viewer'; anything that books, cancels or messages uses 'agent'.
 * Writes go through the service-role client, always scoped by account_id.
 */
export async function reportsContext(min: AccountRole = 'viewer') {
  const ctx = await requireRole(min);
  return { userId: ctx.userId, accountId: ctx.accountId, db: drivingAdmin() };
}

export function reportsError(err: unknown): NextResponse {
  if (err instanceof UnauthorizedError || err instanceof ForbiddenError) return toErrorResponse(err);
  if (err instanceof ReportsError) {
    return NextResponse.json({ error: err.message, code: err.code, ...err.extra }, { status: err.status });
  }
  console.error('[reports] error:', err);
  const message =
    err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string'
      ? (err as { message: string }).message
      : 'Something went wrong';
  return NextResponse.json({ error: message }, { status: 500 });
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') throw new ReportsError('Invalid request body');
  return body as Record<string, unknown>;
}

export const isIsoDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
