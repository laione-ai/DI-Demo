// Reports — calls to /api/driving/reports/*

import type {
  BoardDTO,
  BookingCheckDTO,
  CalendarDTO,
  LessonBrief,
  NotifyResult,
  SuggestDTO,
} from '@/lib/driving/reports/dto';
import type { BookingSystem, ReminderKey } from '@/lib/driving/types';

export class ApiError extends Error {
  constructor(message: string, public status: number, public body: Record<string, unknown>) {
    super(message);
  }
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    cache: 'no-store',
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(typeof body.error === 'string' ? body.error : `Request failed (${res.status})`, res.status, body);
  }
  return body as T;
}

const BASE = '/api/driving/reports';
const post = <T>(url: string, body: unknown) => call<T>(url, { method: 'POST', body: JSON.stringify(body) });

export const reportsApi = {
  board: () => call<BoardDTO>(BASE),
  calendar: (date: string, from: string, to: string) =>
    call<CalendarDTO>(`${BASE}/calendar?date=${date}&from=${from}&to=${to}`),
  suggest: (learnerId: string, instructorId?: string | null, durationMinutes?: number) =>
    post<SuggestDTO>(`${BASE}/suggest`, { learner_id: learnerId, instructor_id: instructorId ?? null, duration_minutes: durationMinutes }),
  check: (body: {
    instructor_id: string;
    starts_at: string;
    ends_at: string;
    learner_id?: string;
    lesson_type?: string;
    reschedule_of?: string | null;
  }) => post<BookingCheckDTO>(`${BASE}/check`, body),
  book: (body: {
    learner_id: string;
    instructor_id: string;
    starts_at: string;
    ends_at: string;
    lesson_type?: string;
    notes?: string | null;
    reminders: ReminderKey[];
    notify: boolean;
    force?: boolean;
    reschedule_of?: string | null;
  }) => post<{ lesson: LessonBrief; notification: NotifyResult; reminders_skipped: ReminderKey[] }>(`${BASE}/book`, body),
  cancel: (lessonId: string, reason: string | null, notify: boolean) =>
    post<{ notification: NotifyResult }>(`${BASE}/lessons/${lessonId}/cancel`, { reason, notify }),
  setReminders: (lessonId: string, keys: ReminderKey[]) =>
    call<{ reminders_skipped: ReminderKey[] }>(`${BASE}/lessons/${lessonId}/reminders`, { method: 'PUT', body: JSON.stringify({ keys }) }),
  remindNow: (lessonId: string) => post<{ notification: NotifyResult }>(`${BASE}/lessons/${lessonId}/remind`, {}),
  message: (learnerId: string, text: string) => post<{ notification: NotifyResult }>(`${BASE}/message`, { learner_id: learnerId, text }),
  review: (learnerId: string, reviewed: boolean) =>
    post<{ reviewed_at: string | null }>(`${BASE}/review`, { learner_id: learnerId, reviewed }),
  setBookingSystem: (bookingSystem: BookingSystem) =>
    call<{ booking_system: BookingSystem }>(`${BASE}/settings`, { method: 'PUT', body: JSON.stringify({ booking_system: bookingSystem }) }),
};

/** A short sentence about whether the WhatsApp message went. */
export function notifyText(n: NotifyResult, firstName: string): string {
  if (!n.attempted) return '';
  if (n.sent && n.demo) return ` Demo mode: WhatsApp to ${firstName} logged, not sent.`;
  if (n.sent) return ` ${firstName} was told on WhatsApp.`;
  return ` WhatsApp not sent: ${n.error ?? 'unknown error'}`;
}
