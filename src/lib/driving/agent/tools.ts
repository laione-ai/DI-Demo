// ============================================================
// Driving Agent — Tool definitions and server-side executors.
//
// Each tool:
//   1. Has a JSON Schema definition (for the LLM)
//   2. Has a server-side executor (calls real service functions)
//   3. Enforces ownership (learners can only view/modify their own data)
//   4. Enforces compliance rules (e.g., minimum 5 completed lessons
//      before booking a driving test/mock test)
//
// The LLM never writes to the database directly.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import type { ToolDefinition, ToolResult, ToolCall } from './types';
import type { DrivingWhatsAppService } from '../whatsapp-service';
import type { DrivingSchoolConfig, Lesson, BookingSystem, PreferredSlot } from '../types';
import {
  createLesson,
  transitionLesson,
  listLessons,
  countCompletedLessons,
} from '../lesson-service';
import {
  getAvailableSlots,
  getNextAvailableDates,
  checkSlotBookable,
} from '../availability-service';
import { commitReschedule } from '../reschedule';
import { formatInSchoolTimezone, getDateInTimezone, schoolLocalToUtc } from '../config';
import { REQUIRED_LESSONS_FOR_TEST, isTestBooking, wantsHuman } from './guards';

/** Default availability window offered to learners: 2 weeks, starting today. */
export const AVAILABILITY_WINDOW_DAYS = 14;

/** Tools that book, move or cancel lessons — only for the 'agent' booking system. */
export const AGENT_BOOKING_TOOLS = [
  'get_instructor_availability',
  'create_booking',
  'reschedule_booking',
  'cancel_booking',
] as const;

/** Tools only used by the 'instructor' booking system. */
export const INSTRUCTOR_MODE_TOOLS = ['note_for_instructor'] as const;

/**
 * The tool list for a school's booking system. With 'instructor', the agent
 * cannot see availability or book/move/cancel anything; it collects details
 * and preferred times, and passes requests on to the instructor.
 */
export function getDrivingTools(bookingSystem: BookingSystem = 'agent'): ToolDefinition[] {
  const hidden: readonly string[] =
    bookingSystem === 'instructor' ? AGENT_BOOKING_TOOLS : INSTRUCTOR_MODE_TOOLS;
  return DRIVING_TOOLS.filter((t) => !hidden.includes(t.name));
}

/** Keep only well-formed preferred slots (max 6), as the agent sent them. */
export function sanitizePreferredSlots(raw: unknown[]): PreferredSlot[] {
  const HHMM = /^([01]?\d|2[0-3]):[0-5]\d$/;
  const pad = (t: string) => t.trim().padStart(5, '0');
  const out: PreferredSlot[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const date = typeof r.date === 'string' ? r.date.trim() : '';
    const from = typeof r.from === 'string' ? r.from.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !HHMM.test(from)) continue;
    const to = typeof r.to === 'string' && HHMM.test(r.to.trim()) ? pad(r.to) : null;
    out.push({
      date,
      from: pad(from),
      to: to && to > pad(from) ? to : null,
      text: typeof r.text === 'string' ? r.text.slice(0, 120) : null,
    });
    if (out.length >= 6) break;
  }
  return out;
}

// -------------------------------------------------------
// Tool definitions (JSON Schemas for the LLM)
// -------------------------------------------------------

export const DRIVING_TOOLS: ToolDefinition[] = [
  {
    name: 'list_instructors',
    description:
      'List all active driving instructors at this school with their transmission type (manual/automatic/both) and service areas (postcodes).',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'get_instructor_availability',
    description:
      'Get available driving lesson slots for a specific instructor. Defaults to the next 2 weeks starting today. Always call this to check real availability before offering times to the learner.',
    parameters: {
      type: 'object',
      properties: {
        instructor_id: {
          type: 'string',
          description: "The instructor's id from the Instructors list (their name also works)",
        },
        from_date: {
          type: 'string',
          description: 'Start date YYYY-MM-DD (optional, defaults to today)',
        },
        to_date: {
          type: 'string',
          description: 'End date YYYY-MM-DD (optional, defaults to 13 days after from_date, i.e. a 2-week window)',
        },
      },
      required: ['instructor_id'],
    },
  },
  {
    name: 'get_my_lessons',
    description:
      "Get the learner's own upcoming lessons. Only returns lessons belonging to the sending phone number.",
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'update_learner_profile',
    description:
      "Save or update the learner's details collected during intake (name, age, postcode, licence status, previous experience, transmission preference, goal, schedule preferences).",
    parameters: {
      type: 'object',
      properties: {
        full_name: {
          type: 'string',
          description: "The learner's full name exactly as on their driving licence or passport (not a nickname)",
        },
        age: { type: 'integer', description: "The learner's age" },
        postcode: { type: 'string', description: "Postcode or area where learner lives" },
        licence_type: {
          type: 'string',
          enum: ['provisional', 'full', 'applied', 'none'],
          description: 'Licence: "provisional", "full", "applied" (applied, waiting for it) or "none" (not applied yet)',
        },
        test_status: {
          type: 'string',
          enum: ['booked', 'not_booked'],
          description: 'Whether they have a driving test booked. If "booked", also send test_date when they give it',
        },
        test_date: {
          type: 'string',
          description: 'Driving test date YYYY-MM-DD, if booked',
        },
        preferred_slots: {
          type: 'array',
          description:
            'Preferred lesson dates/times. Always send the FULL list so far (it replaces the old one). Use real dates worked out from today.',
          items: {
            type: 'object',
            properties: {
              date: { type: 'string', description: 'YYYY-MM-DD' },
              from: { type: 'string', description: 'Earliest start HH:MM (24h, UK time)' },
              to: { type: 'string', description: 'Latest end HH:MM, for a range like "morning"; omit for an exact time' },
              text: { type: 'string', description: 'What they said, e.g. "Friday after 5"' },
            },
            required: ['date', 'from'],
          },
        },
        experience_level: {
          type: 'string',
          description: 'Summary of previous driving experience',
        },
        transmission_preference: {
          type: 'string',
          enum: ['manual', 'automatic'],
          description: 'Manual or automatic preference',
        },
        goal: {
          type: 'string',
          description: 'What they want from lessons: "build confidence", "gain experience", "pass the driving test", or their own words',
        },
        preferred_days: {
          type: 'array',
          items: { type: 'string' },
          description: 'Preferred days of the week',
        },
        preferred_times: {
          type: 'array',
          items: { type: 'string' },
          description: 'Preferred times of day (mornings, evenings, weekends)',
        },
        lessons_per_week: {
          type: 'integer',
          description: 'Desired lessons per week',
        },
        preferred_language: {
          type: 'string',
          description: 'Language they want to chat in, e.g. "English", "Polish", "Urdu"',
        },
      },
      required: [],
    },
  },
  {
    name: 'check_test_eligibility',
    description:
      'Look up the learner in the database and check whether they have completed at least 5 driving LESSONS (completed tests do not count) before they can book a driving test or mock test. Call this whenever the learner asks about a driving test or mock test.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'create_booking',
    description:
      "Book a driving LESSON (standard, intensive, refresher, first_lesson) or a driving TEST / mock test (lesson_type: mock_test). A test is NOT a lesson: for any driving test or mock test you MUST use lesson_type 'mock_test', and the system will refuse it unless the learner has completed at least 5 driving lessons.",
    parameters: {
      type: 'object',
      properties: {
        instructor_id: {
          type: 'string',
          description: "The instructor's id from the Instructors list (their name also works)",
        },
        date: {
          type: 'string',
          description: 'Lesson date YYYY-MM-DD, exactly as shown in the availability you looked up',
        },
        time: {
          type: 'string',
          description: 'Lesson start time HH:MM in UK time (24h), exactly as shown in the availability, e.g. "10:00"',
        },
        starts_at: {
          type: 'string',
          description: 'Alternative to date + time: the exact ISO datetime from the availability result',
        },
        duration_minutes: {
          type: 'integer',
          description: 'Optional, defaults to 60 minutes',
        },
        lesson_type: {
          type: 'string',
          enum: ['standard', 'intensive', 'mock_test', 'refresher', 'first_lesson'],
          description: 'Type of lesson being booked',
        },
        notes: {
          type: 'string',
          description: 'Optional notes or pickup location details',
        },
      },
      required: ['instructor_id'],
    },
  },
  {
    name: 'cancel_booking',
    description:
      'Cancel an existing driving lesson. The learner must confirm before calling this.',
    parameters: {
      type: 'object',
      properties: {
        lesson_id: { type: 'string', description: 'The lesson ID' },
        reason: {
          type: 'string',
          description: 'Optional cancellation reason',
        },
      },
      required: ['lesson_id'],
    },
  },
  {
    name: 'reschedule_booking',
    description:
      'Reschedule an existing driving lesson to a new date and time. Call get_instructor_availability first to verify the slot is open.',
    parameters: {
      type: 'object',
      properties: {
        lesson_id: { type: 'string', description: 'The lesson ID' },
        new_date: {
          type: 'string',
          description: 'New date YYYY-MM-DD, exactly as shown in the availability you looked up',
        },
        new_time: {
          type: 'string',
          description: 'New start time HH:MM in UK time (24h), e.g. "14:00"',
        },
        new_starts_at: {
          type: 'string',
          description: 'Alternative to new_date + new_time: the exact ISO datetime from the availability result',
        },
        new_instructor_id: {
          type: 'string',
          description: 'Optional: only if the learner wants to switch instructors (id or name)',
        },
      },
      required: ['lesson_id'],
    },
  },
  {
    name: 'note_for_instructor',
    description:
      'Instructor-booking schools only. Pass a request to the instructor that only they can handle ' +
      '(e.g. the learner wants to cancel or move a lesson, or asks something about their lessons you cannot answer). ' +
      'The instructor sees it on their Reports page.',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'Short note for the instructor, e.g. "Wants to move Thursday 10:00 to Friday afternoon"' },
      },
      required: ['note'],
    },
  },
  {
    name: 'transfer_to_human',
    description:
      "Hand this conversation over to a human. ONLY use when the learner has explicitly asked to speak to a person, raised a formal complaint, or reported a safety issue. Never use it because the chat is long, you are unsure, no slots were found, or a tool failed — keep helping instead. The system rejects hand-offs the learner did not ask for.",
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Brief reason for the handoff',
        },
      },
      required: ['reason'],
    },
  },
  {
    name: 'react_to_message',
    description:
      'React to the learner message with a single emoji. Use sparingly for quick acknowledgment (e.g. 👍, 🚗, ✅).',
    parameters: {
      type: 'object',
      properties: {
        emoji: {
          type: 'string',
          description: 'Emoji to react with',
        },
      },
      required: ['emoji'],
    },
  },
];

// -------------------------------------------------------
// Helpers: instructor + time resolution
// -------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type InstructorRef = { id: string; full_name: string };
type ResolvedInstructor =
  | { ok: true; instructor: InstructorRef }
  | { ok: false; message: string };

/**
 * Turn whatever the model sent as an instructor reference into a real,
 * active instructor of THIS school. Accepts the id, the full name, or a
 * first name; with only one active instructor, a missing ref resolves to
 * them. The model only sees tool results within a single turn, so on later
 * turns it often has the name but not the id. Resolving here makes that harmless.
 */
export async function resolveInstructor(
  db: SupabaseClient,
  accountId: string,
  ref: unknown,
): Promise<ResolvedInstructor> {
  const { data, error } = await db
    .from('instructors')
    .select('id, full_name')
    .eq('account_id', accountId)
    .eq('is_active', true);
  if (error) throw error;
  const all = (data ?? []) as InstructorRef[];

  const valid = () =>
    all.length
      ? `Use one of: ${all.map((i) => `${i.full_name} (id ${i.id})`).join(', ')}.`
      : 'No instructors are set up at this school.';

  const raw = typeof ref === 'string' ? ref.trim() : '';
  if (!raw) {
    if (all.length === 1) return { ok: true, instructor: all[0] };
    return { ok: false, message: `instructor_id is required. ${valid()}` };
  }

  if (UUID_RE.test(raw)) {
    const byId = all.find((i) => i.id.toLowerCase() === raw.toLowerCase());
    if (byId) return { ok: true, instructor: byId };
  }

  const norm = (v: string) => v.toLowerCase().replace(/[^a-z]/g, ' ').replace(/\s+/g, ' ').trim();
  const want = norm(raw);
  const matches =
    [
      all.filter((i) => norm(i.full_name) === want),
      all.filter((i) => norm(i.full_name).split(' ')[0] === want.split(' ')[0]),
      all.filter((i) => norm(i.full_name).includes(want) || want.includes(norm(i.full_name))),
    ].find((m) => m.length > 0) ?? [];

  if (matches.length === 1) return { ok: true, instructor: matches[0] };
  return {
    ok: false,
    message: matches.length > 1
      ? `"${raw}" matches more than one instructor. ${valid()}`
      : `Unknown instructor "${raw}". ${valid()}`,
  };
}

/**
 * Work out the lesson start from date + time (school-local) or an ISO
 * datetime. Local date + time is preferred: it means the model never has
 * to do timezone or BST arithmetic itself.
 */
export function resolveStart(
  date: unknown,
  time: unknown,
  iso: unknown,
  tz: string,
): string | null {
  const d = typeof date === 'string' ? date.trim() : '';
  const t = typeof time === 'string' ? time.trim() : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(d) && /^\d{1,2}:\d{2}/.test(t)) {
    const [h, m] = t.split(':');
    return schoolLocalToUtc(d, `${h.padStart(2, '0')}:${m.slice(0, 2)}`, tz);
  }
  if (typeof iso === 'string' && iso.trim()) {
    const ms = new Date(iso.trim()).getTime();
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  return null;
}

function notBookableMessage(
  name: string,
  check: { reason: string; date: string; openTimes: string[] },
): string {
  const open = check.openTimes.length
    ? ` ${name}'s open start times on ${check.date}: ${check.openTimes.join(', ')}.`
    : ' Check get_instructor_availability for other days.';
  return `Not booked: ${check.reason}${open} Offer the learner one of the real open times instead.`;
}

// -------------------------------------------------------
// Tool execution context
// -------------------------------------------------------

export interface ToolExecutionContext {
  db: SupabaseClient;
  accountId: string;
  userId: string;
  phone: string;
  learnerId: string | null;
  config: DrivingSchoolConfig;
  conversationId: string;
  waMessageId: string;
  waService: DrivingWhatsAppService;
  /** The learner's latest inbound message (used to validate hand-off requests). */
  inboundText?: string;
  /** The school's booking system (default 'agent'). */
  bookingSystem?: BookingSystem;
}

// -------------------------------------------------------
// Server-side tool executor
// -------------------------------------------------------

export async function executeTool(
  toolCall: ToolCall,
  ctx: ToolExecutionContext,
): Promise<{
  result: ToolResult;
  handoff?: boolean;
  handoffReason?: string;
  lesson?: Lesson;
}> {
  const { db, accountId, userId, phone, learnerId, config } = ctx;
  const args = toolCall.arguments;
  const tz = config.school_timezone || 'Europe/London';
  const bookingSystem: BookingSystem = ctx.bookingSystem ?? config.booking_system ?? 'agent';

  // Instructor-review schools: the agent must never book, move or cancel,
  // even if a model calls a tool it was not given.
  if (
    bookingSystem === 'instructor' &&
    (AGENT_BOOKING_TOOLS as readonly string[]).includes(toolCall.name)
  ) {
    return errorResult(
      toolCall,
      'At this school the instructor books, moves and cancels lessons personally. Do not offer or book times. ' +
        'Save the learner\'s preferred dates/times with update_learner_profile, or pass their request on with note_for_instructor.',
    );
  }

  try {
    switch (toolCall.name) {
      // ====================================================
      // note_for_instructor (instructor booking system)
      // ====================================================
      case 'note_for_instructor': {
        if (!learnerId) return errorResult(toolCall, 'No learner record found.');
        const note = typeof args.note === 'string' ? args.note.trim().slice(0, 500) : '';
        if (!note) return errorResult(toolCall, 'note is required');
        const { error } = await db
          .from('learners')
          .update({ attention_note: note, attention_at: new Date().toISOString(), reviewed_at: null })
          .eq('id', learnerId)
          .eq('account_id', accountId);
        if (error) throw error;
        return {
          result: {
            tool_call_id: toolCall.id,
            name: toolCall.name,
            content: JSON.stringify({
              success: true,
              message: 'Passed on. Tell the learner the instructor will get back to them shortly.',
            }),
          },
        };
      }

      // ====================================================
      // list_instructors
      // ====================================================
      case 'list_instructors': {
        const { data: instructors, error } = await db
          .from('instructors')
          .select('id, full_name, transmission_type, service_areas, badge_reference, badge_verified')
          .eq('account_id', accountId)
          .eq('is_active', true)
          .order('full_name');

        if (error) throw error;

        const annotated = await Promise.all(
          (instructors ?? []).map(async (inst) => {
            try {
              const nextDates = await getNextAvailableDates(
                db,
                accountId,
                inst.id,
                tz,
                1,
                config.default_lesson_minutes || 60,
              );
              return {
                id: inst.id,
                name: inst.full_name,
                transmission: inst.transmission_type,
                service_areas: inst.service_areas,
                badge: inst.badge_verified ? inst.badge_reference : undefined,
                next_available_date: nextDates[0] ?? null,
              };
            } catch {
              return {
                id: inst.id,
                name: inst.full_name,
                transmission: inst.transmission_type,
                service_areas: inst.service_areas,
                next_available_date: null,
              };
            }
          }),
        );

        if (annotated.length === 0) {
          // Usually a setup problem (no instructor rows for this account, or all
          // inactive) — make it loud in the server logs, and stop the model from
          // telling the learner to "message again later".
          console.warn('[driving agent] list_instructors: no active instructors for account', accountId);
          return {
            result: {
              tool_call_id: toolCall.id,
              name: toolCall.name,
              content: JSON.stringify({
                instructors: [],
                note:
                  'No instructors are set up right now. Do NOT ask the learner to message again later and do not invent slots. ' +
                  'Say the team will check the diary and message them with some times shortly, then carry on with any intake questions still to ask.',
              }),
            },
          };
        }

        return {
          result: {
            tool_call_id: toolCall.id,
            name: toolCall.name,
            content: JSON.stringify({ instructors: annotated }),
          },
        };
      }

      // ====================================================
      // get_instructor_availability
      // ====================================================
      case 'get_instructor_availability': {
        const resolved = await resolveInstructor(db, accountId, args.instructor_id);
        if (!resolved.ok) return errorResult(toolCall, resolved.message);
        const instructorId = resolved.instructor.id;

        // Default window: the next 2 weeks starting today (school timezone).
        // Slots earlier than "now" are dropped by the availability engine.
        const fromDate = (args.from_date as string) || getDateInTimezone(new Date(), tz);
        const toDateDefault = new Date(fromDate + 'T00:00:00Z');
        toDateDefault.setUTCDate(toDateDefault.getUTCDate() + AVAILABILITY_WINDOW_DAYS - 1);
        const toDate = (args.to_date as string) || toDateDefault.toISOString().slice(0, 10);

        const availability = await getAvailableSlots(
          db,
          accountId,
          instructorId,
          fromDate,
          toDate,
          tz,
          config.default_lesson_minutes || 60,
        );

        const summary = availability
          .map((day) => ({
            date: day.date,
            day_name: day.day_name,
            available_slots: day.slots
              .filter((s) => s.available)
              .map((s) => ({ time: s.time, datetime: s.datetime })),
          }))
          .filter((d) => d.available_slots.length > 0);

        return {
          result: {
            tool_call_id: toolCall.id,
            name: toolCall.name,
            content: JSON.stringify({
              instructor_id: instructorId,
              instructor_name: resolved.instructor.full_name,
              from_date: fromDate,
              to_date: toDate,
              timezone: tz,
              available_days: summary,
            }),
          },
        };
      }

      // ====================================================
      // get_my_lessons
      // ====================================================
      case 'get_my_lessons': {
        if (!learnerId) {
          return errorResult(toolCall, 'No learner record found on file for this phone number.');
        }

        const { data: lessons } = await listLessons(db, accountId, {
          learner_id: learnerId,
          status: ['scheduled', 'reminder_sent', 'confirmed', 'pending_approval'],
          from_date: new Date().toISOString(),
          limit: 10,
        });

        const formatted = lessons.map((l) => ({
          id: l.id,
          date: formatInSchoolTimezone(l.starts_at, tz, {
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric',
          }),
          time: formatInSchoolTimezone(l.starts_at, tz, {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }),
          starts_at: l.starts_at,
          instructor: l.instructor?.full_name ?? 'Unknown',
          instructor_id: l.instructor_id,
          status: l.status,
          lesson_type: l.lesson_type,
          duration_minutes: l.duration_minutes,
        }));

        return {
          result: {
            tool_call_id: toolCall.id,
            name: toolCall.name,
            content: JSON.stringify({ lessons: formatted }),
          },
        };
      }

      // ====================================================
      // update_learner_profile
      // ====================================================
      case 'update_learner_profile': {
        if (!learnerId) {
          return errorResult(toolCall, 'No learner record found to update.');
        }

        const updates: Record<string, unknown> = {
          updated_at: new Date().toISOString(),
        };

        if (args.full_name) {
          updates.full_name = (args.full_name as string).trim();
          updates.name_confirmed = true;
        }
        if (args.age) updates.age = args.age;
        if (args.postcode) {
          // A UK postcode is stored in capitals; an area name ("Kingston") keeps its own casing.
          const where = (args.postcode as string).trim();
          updates.postcode = /^[A-Za-z]{1,2}\d/.test(where) ? where.toUpperCase() : where;
        }
        if (args.licence_type) updates.licence_type = args.licence_type;
        if (args.experience_level) updates.experience_level = args.experience_level;
        if (args.transmission_preference) updates.transmission_preference = args.transmission_preference;
        if (args.goal) updates.goal = args.goal;
        if (args.preferred_days) updates.preferred_days = args.preferred_days;
        if (args.preferred_times) updates.preferred_times = args.preferred_times;
        if (args.lessons_per_week) updates.lessons_per_week = args.lessons_per_week;
        if (args.preferred_language) {
          updates.preferred_language = (args.preferred_language as string).trim();
          updates.language_confirmed = true;
        }
        if (args.test_status === 'booked' || args.test_status === 'not_booked') {
          updates.test_status = args.test_status;
          if (args.test_status === 'not_booked') updates.test_date = null;
        }
        if (typeof args.test_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.test_date)) {
          updates.test_date = args.test_date;
          updates.test_status = 'booked';
        }
        if (Array.isArray(args.preferred_slots)) {
          updates.preferred_slots = sanitizePreferredSlots(args.preferred_slots);
        }

        const { error: updateErr } = await db
          .from('learners')
          .update(updates)
          .eq('id', learnerId)
          .eq('account_id', accountId);

        if (updateErr) {
          console.error('[driving agent] update_learner_profile error:', updateErr);
          return errorResult(toolCall, 'Failed to update learner profile.');
        }

        // Also sync contact name in CRM
        if (updates.full_name) {
          const { data: learnerRec } = await db
            .from('learners')
            .select('contact_id')
            .eq('id', learnerId)
            .maybeSingle();

          if (learnerRec?.contact_id) {
            await db
              .from('contacts')
              .update({ name: updates.full_name })
              .eq('id', learnerRec.contact_id);
          }
        }

        return {
          result: {
            tool_call_id: toolCall.id,
            name: toolCall.name,
            content: JSON.stringify({ success: true, updated_fields: Object.keys(updates) }),
          },
        };
      }

      // ====================================================
      // check_test_eligibility
      // ====================================================
      case 'check_test_eligibility': {
        if (!learnerId) {
          return errorResult(toolCall, 'No learner record found to verify test eligibility.');
        }

        const counts = await countCompletedLessons(db, accountId, learnerId);
        const REQUIRED_CLASSES = REQUIRED_LESSONS_FOR_TEST;
        const eligible = counts.totalCompleted >= REQUIRED_CLASSES;

        return {
          result: {
            tool_call_id: toolCall.id,
            name: toolCall.name,
            content: JSON.stringify({
              eligible,
              completed_lessons: counts.totalCompleted,
              required_lessons: REQUIRED_CLASSES,
              lessons_still_needed: Math.max(0, REQUIRED_CLASSES - counts.totalCompleted),
              note: 'Counts completed driving lessons only; completed tests/mock tests are not lessons.',
              message: eligible
                ? `Learner has completed ${counts.totalCompleted} lessons (minimum ${REQUIRED_CLASSES} required). Eligible to book a driving test/mock test!`
                : `Learner has only completed ${counts.totalCompleted} lessons. School policy requires at least ${REQUIRED_CLASSES} completed lessons before a driving test or mock test can be booked. Do NOT book the test; offer regular driving lessons instead.`,
            }),
          },
        };
      }

      // ====================================================
      // create_booking
      // ====================================================
      case 'create_booking': {
        const lessonType = (args.lesson_type as string) || 'standard';
        const startsAt = resolveStart(args.date, args.time, args.starts_at, tz);
        if (!startsAt) {
          return errorResult(toolCall, 'Give the lesson date (YYYY-MM-DD) and time (HH:MM, UK time) from the availability you looked up.');
        }

        if (!learnerId) {
          return errorResult(toolCall, 'Cannot book: no learner record found.');
        }

        // 5-lesson check for any driving test / mock test. A test is not a lesson, and the
        // gate must not depend on the model picking the right lesson_type, so notes that
        // describe a driving/mock test are treated as a test booking too.
        if (isTestBooking(lessonType, args.notes as string | undefined)) {
          const counts = await countCompletedLessons(db, accountId, learnerId);
          if (counts.totalCompleted < REQUIRED_LESSONS_FOR_TEST) {
            return errorResult(
              toolCall,
              `Cannot book a driving test or mock test: Learner has completed ${counts.totalCompleted} lesson(s), but a minimum of ${REQUIRED_LESSONS_FOR_TEST} completed lessons is required. Please offer a standard lesson first.`,
            );
          }
        }

        const resolved = await resolveInstructor(db, accountId, args.instructor_id);
        if (!resolved.ok) return errorResult(toolCall, resolved.message);
        const instructorId = resolved.instructor.id;
        const slotMinutes = config.default_lesson_minutes || 60;
        const durationMinutes = (args.duration_minutes as number) || slotMinutes;

        // Only book times that are genuinely open (working hours, breaks,
        // days off, minimum notice, other lessons), whatever the model sent.
        const check = await checkSlotBookable(
          db, accountId, instructorId, startsAt, tz, slotMinutes, durationMinutes,
        );
        if (!check.ok) {
          return errorResult(toolCall, notBookableMessage(resolved.instructor.full_name, check));
        }

        try {
          const lesson = await createLesson(db, accountId, userId, {
            learner_id: learnerId,
            instructor_id: instructorId,
            starts_at: check.startsAt,
            duration_minutes: durationMinutes,
            lesson_type: lessonType,
            notes: args.notes as string | undefined,
          });

          // Mark booked_via as agent
          await db
            .from('lessons')
            .update({ booked_via: 'agent' })
            .eq('id', lesson.id);

          const calendarUid = `driving-${lesson.id}@${config.school_name.replace(/\s+/g, '-').toLowerCase()}`;
          await db
            .from('lessons')
            .update({ calendar_uid: calendarUid })
            .eq('id', lesson.id);

          lesson.booked_via = 'agent';
          lesson.calendar_uid = calendarUid;

          return {
            result: {
              tool_call_id: toolCall.id,
              name: toolCall.name,
              content: JSON.stringify({
                success: true,
                lesson: {
                  id: lesson.id,
                  date: formatInSchoolTimezone(lesson.starts_at, tz, {
                    weekday: 'long',
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                  }),
                  time: formatInSchoolTimezone(lesson.starts_at, tz, {
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  }),
                  instructor: lesson.instructor?.full_name,
                  lesson_type: lesson.lesson_type,
                  duration_minutes: lesson.duration_minutes,
                },
              }),
            },
            lesson,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.includes('conflicts with an existing lesson')) {
            return errorResult(
              toolCall,
              'That time slot was just taken. Please check availability again and offer the learner an alternative slot.',
            );
          }
          return errorResult(toolCall, `Booking failed: ${message}`);
        }
      }

      // ====================================================
      // cancel_booking
      // ====================================================
      case 'cancel_booking': {
        const lessonId = args.lesson_id as string;
        if (!lessonId) {
          return errorResult(toolCall, 'lesson_id is required');
        }

        const isOwner = await verifyLessonOwnership(db, accountId, lessonId, learnerId);
        if (!isOwner) {
          return errorResult(toolCall, 'Lesson not found or does not belong to this learner.');
        }

        try {
          const lesson = await transitionLesson(
            db,
            accountId,
            lessonId,
            'cancelled',
            'learner_via_agent',
            { reason: (args.reason as string) ?? 'Learner cancelled via chat' },
          );

          return {
            result: {
              tool_call_id: toolCall.id,
              name: toolCall.name,
              content: JSON.stringify({
                success: true,
                cancelled_lesson: {
                  id: lesson.id,
                  date: formatInSchoolTimezone(lesson.starts_at, tz, {
                    weekday: 'long',
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                  }),
                  time: formatInSchoolTimezone(lesson.starts_at, tz, {
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  }),
                  instructor: lesson.instructor?.full_name,
                },
              }),
            },
            lesson,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return errorResult(toolCall, `Cancellation failed: ${message}`);
        }
      }

      // ====================================================
      // reschedule_booking
      // ====================================================
      case 'reschedule_booking': {
        const lessonId = args.lesson_id as string;
        const newStartsAt = resolveStart(args.new_date, args.new_time, args.new_starts_at, tz);
        if (!lessonId || !newStartsAt) {
          return errorResult(toolCall, 'lesson_id and the new date (YYYY-MM-DD) + time (HH:MM, UK time) are required');
        }

        const isOwner = await verifyLessonOwnership(db, accountId, lessonId, learnerId);
        if (!isOwner) {
          return errorResult(toolCall, 'Lesson not found or does not belong to this learner.');
        }

        const { data: oldLesson } = await db
          .from('lessons')
          .select('*, learner:learners(*), instructor:instructors(*)')
          .eq('id', lessonId)
          .eq('account_id', accountId)
          .single();

        if (!oldLesson) {
          return errorResult(toolCall, 'Lesson not found.');
        }

        let newInstructorId: string | undefined;
        let targetName = (oldLesson as Lesson).instructor?.full_name ?? 'The instructor';
        if (args.new_instructor_id) {
          const resolved = await resolveInstructor(db, accountId, args.new_instructor_id);
          if (!resolved.ok) return errorResult(toolCall, resolved.message);
          newInstructorId = resolved.instructor.id;
          targetName = resolved.instructor.full_name;
        }

        const slotMinutes = config.default_lesson_minutes || 60;
        const check = await checkSlotBookable(
          db,
          accountId,
          newInstructorId ?? (oldLesson as Lesson).instructor_id,
          newStartsAt,
          tz,
          slotMinutes,
          (oldLesson as Lesson).duration_minutes || slotMinutes,
        );
        if (!check.ok) {
          return errorResult(toolCall, notBookableMessage(targetName, check));
        }

        try {
          const { newLesson } = await commitReschedule({
            db,
            accountId,
            oldLesson: oldLesson as Lesson,
            newStartsAt: new Date(check.startsAt),
            config,
            newInstructorId,
            actor: 'learner_via_agent',
            bookedVia: 'agent',
          });

          return {
            result: {
              tool_call_id: toolCall.id,
              name: toolCall.name,
              content: JSON.stringify({
                success: true,
                new_lesson: {
                  id: newLesson.id,
                  date: formatInSchoolTimezone(newLesson.starts_at, tz, {
                    weekday: 'long',
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                  }),
                  time: formatInSchoolTimezone(newLesson.starts_at, tz, {
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  }),
                  instructor: oldLesson.instructor?.full_name,
                  lesson_type: newLesson.lesson_type,
                },
              }),
            },
            lesson: newLesson,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return errorResult(toolCall, `Reschedule failed: ${message}`);
        }
      }

      // ====================================================
      // transfer_to_human
      // ====================================================
      case 'transfer_to_human': {
        const reason = (args.reason as string) ?? 'Learner requested human assistance';

        // Only hand off when the learner actually asked for a person / complained.
        // Otherwise the model must keep helping and follow the conversation script.
        if (ctx.inboundText !== undefined && !wantsHuman(ctx.inboundText)) {
          return {
            result: {
              tool_call_id: toolCall.id,
              name: toolCall.name,
              content: JSON.stringify({
                success: false,
                error:
                  'Hand-off refused: the learner has not asked to speak to a person, complained, or reported a safety issue. ' +
                  'Do NOT transfer. Continue helping and follow the conversation flow for the current step.',
              }),
            },
          };
        }

        return {
          result: {
            tool_call_id: toolCall.id,
            name: toolCall.name,
            content: JSON.stringify({
              success: true,
              message: 'Conversation transferred to instructor / school staff.',
            }),
          },
          handoff: true,
          handoffReason: reason,
        };
      }

      // ====================================================
      // react_to_message
      // ====================================================
      case 'react_to_message': {
        const emoji = args.emoji as string;
        if (!emoji) return errorResult(toolCall, 'emoji is required');

        try {
          await ctx.waService.sendReaction({
            accountId,
            phone,
            targetMessageId: ctx.waMessageId,
            emoji,
          });
        } catch (err) {
          console.warn('[driving agent] react_to_message non-blocking warning:', err);
        }

        return {
          result: {
            tool_call_id: toolCall.id,
            name: toolCall.name,
            content: JSON.stringify({ success: true, emoji }),
          },
        };
      }

      default:
        return errorResult(toolCall, `Unknown tool: ${toolCall.name}`);
    }
  } catch (err) {
    console.error(`[driving agent] tool execution error (${toolCall.name}):`, err);
    const message = err instanceof Error ? err.message : String(err);
    return errorResult(toolCall, `Error executing ${toolCall.name}: ${message}`);
  }
}

function errorResult(toolCall: ToolCall, message: string): { result: ToolResult } {
  return {
    result: {
      tool_call_id: toolCall.id,
      name: toolCall.name,
      content: JSON.stringify({ error: message }),
    },
  };
}

async function verifyLessonOwnership(
  db: SupabaseClient,
  accountId: string,
  lessonId: string,
  learnerId: string | null,
): Promise<boolean> {
  if (!learnerId) return false;

  const { data, error } = await db
    .from('lessons')
    .select('id')
    .eq('id', lessonId)
    .eq('account_id', accountId)
    .eq('learner_id', learnerId)
    .maybeSingle();

  return !error && !!data;
}
