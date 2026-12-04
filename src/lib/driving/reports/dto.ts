// ============================================================
// Reports — data shapes shared by the API and the page.
// Types only: safe to import from client components.
// ============================================================

import type {
  BookingSystem,
  LessonStatus,
  LessonType,
  PreferredSlot,
  ReminderKey,
  BreakPeriod,
} from '../types';

export type Priority = 'High' | 'Medium' | 'Low';

export interface LessonBrief {
  id: string;
  starts_at: string;
  ends_at: string;
  duration_minutes: number;
  status: LessonStatus;
  lesson_type: LessonType | string;
  instructor_id: string;
  instructor_name: string;
  notes: string | null;
  booked_via: string | null;
  /** When the class was marked finished (status 'completed'). */
  completed_at: string | null;
}

export interface ReminderDTO {
  id: string;
  key: ReminderKey | null;
  label: string;
  scheduled_at: string;
  sent_at: string | null;
  status: 'pending' | 'sent' | 'delivered' | 'cancelled' | 'failed';
  error: string | null;
}

export interface LearnerDTO {
  id: string;
  name: string;
  phone: string;
  /** When they last got in touch */
  contacted_at: string;
  /** YYYY-MM-DD in the school's timezone (the latest day they got in touch) */
  contacted_date: string;
  /** Every day in the last week they got in touch, newest first */
  contacted_dates: string[];
  age: number | null;
  postcode: string | null;
  licence_type: 'provisional' | 'full' | 'applied' | 'none' | null;
  transmission: 'manual' | 'automatic' | null;
  experience: string | null;
  goal: string | null;
  language: string | null;
  lessons_per_week: number | null;
  preferred_days: string[];
  preferred_times: string[];
  preferred_slots: PreferredSlot[];
  test_date: string | null;
  test_status: 'booked' | 'not_booked' | null;
  days_to_test: number | null;
  priority: Priority;
  stage: { completed: number; upcoming: number; label: string; kind: 'enquiry' | 'booked' | 'done' };
  reviewed_at: string | null;
  attention_note: string | null;
  attention_at: string | null;
  /** WhatsApp only allows free-form messages within 24h of the learner's last message. */
  window_open: boolean;
  /** Future lessons (soonest first). */
  upcoming: LessonBrief[];
}

export interface ActiveItemDTO {
  lesson: LessonBrief & { class_no: number };
  learner: LearnerDTO;
  reminders: ReminderDTO[];
  /** The learner's next lesson after this one, if booked. */
  next_booked: LessonBrief | null;
}

export interface InstructorDTO {
  id: string;
  name: string;
  transmission: string | null;
}

export interface DayCount {
  date: string;
  count: number;
}

export interface BoardDTO {
  now: string;
  today: string;
  timezone: string;
  school_name: string;
  booking_system: BookingSystem;
  demo_mode: boolean;
  agent_enabled: boolean;
  default_lesson_minutes: number;
  instructors: InstructorDTO[];
  /** First day of the 7-day window shown in each tab (the arrows move these). */
  prospect_from: string;
  active_from: string;
  prospects: LearnerDTO[];
  prospect_days: DayCount[];
  active: ActiveItemDTO[];
  active_days: DayCount[];
}

export interface DayPlanDTO {
  date: string;
  open: boolean;
  start: string | null;
  end: string | null;
  breaks: BreakPeriod[];
  reason: string | null;
  /** The instructor changed this day (otherwise it is their normal week). */
  custom: boolean;
}

/** How a day looks across all instructors, for the diary's date strip. */
export type DayMark = 'normal' | 'changed' | 'off';

export interface CalendarDTO {
  date: string;
  today: string;
  timezone: string;
  days: Array<DayCount & { mark: DayMark }>;
  instructors: Array<
    InstructorDTO & {
      plan: DayPlanDTO;
      /** Their usual hours on this weekday (null = normally not working). */
      normal: { start: string; end: string } | null;
    }
  >;
  items: ActiveItemDTO[];
}

export interface AvailabilityConflictDTO {
  lesson_id: string;
  learner_name: string;
  starts_at: string;
  ends_at: string;
  problem: string;
}

export interface SuggestOptionDTO {
  start: string;
  end: string;
  kind: 'preferred' | 'nearest' | 'extra';
  prefIndex: number | null;
  note: string;
}

export interface SuggestDTO {
  learner_id: string;
  instructor_id: string;
  instructor_name: string;
  duration_minutes: number;
  priority: Priority;
  checks: Array<{
    index: number;
    pref: PreferredSlot;
    status: 'available' | 'unavailable' | 'past';
    reason: string | null;
    option: SuggestOptionDTO | null;
  }>;
  options: SuggestOptionDTO[];
}

export interface NotifyResult {
  attempted: boolean;
  sent: boolean;
  demo: boolean;
  error: string | null;
}

export interface BookingCheckDTO {
  ok: boolean;
  clash: { learner_name: string; starts_at: string; ends_at: string } | null;
  warnings: string[];
}
