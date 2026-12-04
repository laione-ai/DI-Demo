# Driving Instructor WhatsApp AI Booking Agent

## Overview

LessonDesk is a conversational WhatsApp AI booking agent specifically built for UK driving instructors and driving schools. It handles inbound enquiries from prospective learners, guides them through structured intake questions, checks instructor availability by service area and transmission type (manual / automatic), schedules lessons, manages cancellations and reschedules, sends reminder notifications, and enforces school policies (including the 5-lesson minimum prerequisite for driving test bookings).

---

## Typical Client Conversation Flow

The agent texts like a person on the team: short messages, **one question per message**, no lists or bold, at most one emoji. It works through the intake one question at a time and skips anything already on file:

```
Learner:  Hi, I'm looking for driving lessons. Can you give me some information?
Agent:    Hi! Thanks for getting in touch. Are you happy chatting in English, or is there another language you'd prefer?
Learner:  English is fine.
Agent:    Cool. Can I take your full name, as it is on your driving licence or passport?
Learner:  Ahmed Khan
Agent:    Thanks Ahmed. And how old are you?
Learner:  24
Agent:    Whereabouts do you live? Just the postcode or area is fine.
Learner:  SW17
Agent:    Ah, Tooting. Have you got your provisional licence, or a full one?
...       (manual or automatic → driving experience so far → goal: confidence / experience /
           pass the test → test coming up, and when → lessons per week → dates/times for the first lesson)
Learner:  Weekday evenings, preferably Friday.
Agent:    Kevin's free Friday at 3 or 4pm, or Thursday at 6pm. Would any of those work?
```

The questions, in order (`agent/intake-flow.ts`):

1. Which language they'd like to continue in
2. Full name, exactly as on their driving licence or passport
3. Age
4. Where they live (postcode or area)
5. Provisional or full licence
6. Manual or automatic
7. Driving / learning experience so far
8. Goal: build confidence, gain experience, or pass the driving test
9. Driving test coming up, and when (a "yes" without a date gets a follow-up asking for the date)
10. Lessons per week
11. Preferred dates / times for the first lesson (instructor booking: at least 3 options)

### Reads like a person, not a system

- **Style rules in the prompt**: short texts, everyday UK wording, no praise opener every time, no long dashes, no customer-service phrases, name only now and then, at most one emoji. It never invents a personal name, and if sincerely asked it says it's the school's AI assistant.
- **Enforced in code** (`agent/style.ts`) on every reply: long dashes become a comma or full stop, stock phrases are dropped, no name in two messages running, no repeated opening word or run of "Lovely/Perfect/Great", one emoji and one "!" at most.
- **Never repeats itself** (`agent/engine.ts`): if a reply mostly repeats an earlier one, the model is asked once more; if it still repeats and the learner only said "ok"/"thanks", a short sign-off goes instead.
- **Paced like a person** (`agent/dispatch.ts`): the learner's message is marked read with "typing…" straight away; the agent waits ~4 seconds in case more messages follow and then answers them together; replies may go as two bubbles (reaction, then question), each after a typing time that fits its length. Set `DRIVING_AGENT_INSTANT=true` to turn the pauses off.
- Fixed replies to reminder buttons (Confirm / Cancel / Reschedule) are written the same way.

How it is enforced:

| Piece | File | What it does |
|---|---|---|
| Question queue | `agent/intake-flow.ts` | Works out the single next question from the learner row; skips a question after it has been asked twice in a session (no loops) |
| Texting style | `agent/prompt.ts` | Tells the model how a person texts: one question, short, plain, honest if sincerely asked whether it's a bot |
| Style guard | `agent/style.ts` | Runs on every reply: drops anything after the first question, strips markdown |
| Language | `agent/prompt.ts`, migration `045` | Once the learner picks a language (`language_confirmed`), every reply is written in it |
| Instructor lookup | `agent/tools.ts` `resolveInstructor` | Tools accept the instructor's id *or name*; the prompt lists ids. Fixes "Instructor not found" on follow-up turns |
| Slot memory | `agent/availability-memory.ts` | Availability looked up in one turn is saved in the session and shown in later turns, so "Thursday at 10 please" books the exact slot |
| Booking guard | `availability-service.ts` `checkSlotBookable` | `create_booking` / `reschedule_booking` only accept a genuinely open slot (hours, breaks, days off, other lessons, `min_notice_hours`); otherwise they return the real open times |
| Plain date + time | `agent/tools.ts` `resolveStart` | The model books with `date` + `time` in UK time; the server converts to UTC (handles BST) |

## Two booking systems (choose per client)

Each school picks who books lessons. The switch is at the top of the **Reports** page (admins only), stored in `driving_school_config.booking_system`:

| `booking_system` | WhatsApp agent | Who books |
|---|---|---|
| `agent` (default) | Collects details, checks the diary and books, moves and cancels lessons itself (the original behaviour). | The agent |
| `instructor` | Collects details plus **at least 3 preferred dates and times**, then says the instructor will confirm. It has no booking tools; a booking call is also refused on the server. Requests to cancel or move a lesson are passed on with `note_for_instructor`, and a reminder's "Reschedule" button flags the lesson instead of rebooking. | The instructor, on the Reports page |

The test date the learner gives drives the priority shown in Reports.

The agent honours the inbox's per-thread pause: after **Take over** (or a handoff) it stays quiet on that conversation until **Resume AI**. A driving school never falls through to the inbox's general AI assistant, even if the driving agent errors.

## Reports page (`/reports`)

The instructor's Learner Desk, built from the approved HTML design, with live data.

- **Daily Prospective Learners**: who got in touch in the last 7 days, most urgent first (test in under 2 weeks is High, under 4 weeks Medium). The summary shows licence, test date, area and car type, every answer from the WhatsApp chat, and their preferred dates and times.
  - **AI booking** checks each preferred date/time against the instructor's real diary, says why one isn't free, and offers the nearest free time. Extra picks are added if there are fewer than 3.
  - **Manual booking** takes any start and end time to the minute (e.g. 10:47–11:47). A clash blocks it; outside working hours or in a break only warns ("Book anyway").
  - **Send message** sends a WhatsApp message (also shown in the Inbox).
  - **Review completed** (bottom left) marks the learner with a green tick and edge in the list. It also clears any note the agent left for the instructor.
- **Active Learners**: lessons in the next 7 days, each showing whether a reminder was sent or set and whether the next lesson is booked. The summary has **Set reminders** (day before 6pm, morning 8am, 2 hours before, or send now), **Reschedule**, **Cancel booking** and **Book next class**.
- **Class finished** (bottom left of an Active learner's summary, and in the diary's booking box): ticks off a class once it has started. The lesson becomes `completed`, the learner's `lessons_completed` goes up (not for mock tests), pending reminders stop, and it's written to the lesson audit, the same as the automatic end-of-lesson job, so class numbers and the 5-lessons-before-a-test rule stay right. Finished classes stay in the Active list with a green edge, a tick and "Class finished", without opening them; the diary marks them "Finished". Click again to undo (back to the status it had). A no-show can be corrected the same way.
- **Arrows** either side of each 7-day strip show the week before or after. Prospects can go back up to a year (not past today); Active Learners can go back (lessons that already happened, with Message and Book next class only) or ahead. "Back to this week" returns to the default.
- **Diary** (below the two lists): dates across the top, time down the side, a column per instructor; working hours, times not available and days off are shaded. Click a booking for its details (class, type, priority, reminders) with **Cancel booking**, **Reschedule**, **Send reminder** and **Book next class**. Every pop-up has a close button (top right), as well as Esc and clicking outside.
- **Set hours** (in the diary, today or later): normal hours, **not working**, or **different hours**, plus **times you can't do** (lunch, an appointment) and a note (e.g. "Holiday"), for one day or every day up to a chosen date. Saved as `instructor_availability` overrides, so the diary, the manual-booking warnings, **AI booking** and the WhatsApp agent (when it books) all use them. If booked lessons fall outside the new hours, they're listed first ("Save anyway"); lessons are never cancelled automatically. Changed days show a dot on the diary's date strip, days off show "Off", and the column header shows "Changed" with the note.
- Every booking, move and cancellation is sent to the learner on WhatsApp (unless unticked), and the page refreshes every 30 seconds.
- WhatsApp only allows normal messages within 24 hours of the learner's last message. The page warns when that window is closed.

| Piece | File |
|---|---|
| Page | `src/app/(dashboard)/reports/page.tsx`, `src/components/reports/*` |
| API | `src/app/api/driving/reports/**` |
| Logic (priority, diary plans, AI matching) | `src/lib/driving/reports/logic.ts` |
| Data + actions | `src/lib/driving/reports/data.ts`, `actions.ts` |
| Schema | `supabase/migrations/046_instructor_review_booking.sql` |

## Demo instructor (Kevin)

`supabase/seed/kevin_demo_instructor.sql` adds a test instructor, Kevin (manual + automatic, ADI-verified, all London), with a 2-hour minimum notice and a fixed pattern for this week and next (anchored to Monday): two days off, a short Saturday, afternoon-only and morning-only days, lunch breaks, a 3-hour block, and three already-booked evening slots. Run it in the Supabase SQL editor. Set `v_test_phone` to the number you test from. It's safe to re-run: Kevin is updated in place (never deleted, which would cascade-delete real bookings). The agent's `get_instructor_availability` now defaults to the same 2-week window starting today.

---

## 5-Lesson Minimum Rule for Driving Tests

Anyone attempting to book a **driving test** or **mock driving test** (`mock_test`) is checked against the database:

1. **`check_test_eligibility` Tool**:
   - Queries the database for completed lessons (`status = 'completed'` in `lessons` table, plus base `lessons_completed` on the learner profile).
   - If `totalCompleted < 5`: The agent politely informs the learner that school policy requires at least 5 completed lessons with an instructor before a test or mock test can be booked. It offers standard practice lessons to reach the 5-lesson requirement.
   - If `totalCompleted >= 5`: The agent confirms eligibility and proceeds with slot booking.
2. **Server-Side Enforcement**:
   - `create_booking` enforces this check on the server side: any attempt to book a `mock_test` with `< 5` completed lessons fails with a clear validation error, preventing hallucinated bookings.

---

## Architecture & File Layout

| Path | Purpose |
|---|---|
| `supabase/migrations/044_driving_instructor.sql` | Migration transforming dental schema to driving school schema |
| `src/lib/driving/types.ts` | TypeScript types for instructors, learners, lessons, slots, and reminders |
| `src/lib/driving/config.ts` | Config loader (defaults: `Europe/London`, `en-GB`, 60-min default lesson) |
| `src/lib/driving/admin-client.ts` | Service-role Supabase client (`drivingAdmin()`) |
| `src/lib/driving/lesson-service.ts` | Lesson CRUD, state machine, and `countCompletedLessons()` |
| `src/lib/driving/availability-service.ts` | Pure slot engine respecting instructor hours, breaks, and existing lessons |
| `src/lib/driving/reminder-service.ts` | 12-hour and 1-hour pre-lesson reminders |
| `src/lib/driving/whatsapp-service.ts` | WhatsApp integration for text, interactive buttons, and reactions |
| `src/lib/driving/calendar.ts` | Google Calendar deep link and `.ics` download with 1h alarm |
| `src/lib/driving/reschedule.ts` | Atomic reschedule transaction for both buttons and agent |
| `src/lib/driving/seed.ts` | Demo seed data with realistic UK instructors and learners |
| `src/lib/driving/webhook-handler.ts` | WhatsApp interactive button router (`driving_confirm`, `driving_reschedule`, etc.) |
| `src/lib/driving/agent/dispatch.ts` | Inbound webhook dispatch for driving conversations |
| `src/lib/driving/agent/engine.ts` | Core agent tool-calling loop with deterministic confirmations |
| `src/lib/driving/agent/tools.ts` | 10 driving tools including `check_test_eligibility` and `update_learner_profile` |
| `src/lib/driving/agent/prompt.ts` | Multi-step system prompt builder matching the enquiry flow |
| `src/lib/driving/agent/session.ts` | 24-hour sliding session management in `driving_agent_sessions` |
| `src/lib/driving/agent/providers.ts` | Provider-agnostic tool calling (OpenAI + Anthropic) |
| `src/app/api/driving/*` | REST API routes for config, instructors, learners, lessons, cron, seed |
| `src/app/(dashboard)/appointments/page.tsx` | Dashboard UI for viewing driving lessons and instructor schedule |

---

## Driving Agent Tools

| Tool | Purpose |
|---|---|
| `list_instructors` | List instructors, transmission types (manual/automatic/both), and service postcode areas |
| `get_instructor_availability` | Fetch live available lesson slots for an instructor |
| `get_my_lessons` | Retrieve upcoming lessons for the learner's phone number |
| `update_learner_profile` | Persist intake info (name, age, postcode, licence type, experience, goal, preferred times) |
| `check_test_eligibility` | Query DB to confirm whether learner has completed >= 5 lessons for test booking |
| `create_booking` | Book a lesson; enforces 5-lesson requirement if `lesson_type === 'mock_test'` |
| `cancel_booking` | Cancel a lesson with ownership verification |
| `reschedule_booking` | Reschedule to an open slot with ownership verification |
| `transfer_to_human` | Handoff conversation to human instructor |
| `react_to_message` | Non-blocking emoji reactions for quick acknowledgments |

---

## Interactive WhatsApp Buttons

Reminders and reschedule messages use interactive buttons prefixed with `driving_`:
- `driving_confirm`: Confirms the upcoming lesson immediately
- `driving_cancel`: Cancels the lesson and logs audit event
- `driving_reschedule`: Starts a 3-step date and time slot picker in chat
