-- ============================================================
-- Migration 046: Instructor-review booking system + Reports page
--
-- Adds a per-school choice of booking system:
--   'agent'      — the WhatsApp agent books lessons itself (existing behaviour)
--   'instructor' — the agent only collects the learner's details and at least
--                  three preferred dates/times; the instructor (DI) books from
--                  the Reports page, and the learner is notified on WhatsApp.
--
-- Also:
--   - learners: preferred_slots, test_status, review + attention flags,
--               licence_type gains 'applied' / 'none'
--   - lesson_reminders: reminder_key for instructor-chosen reminders,
--               and the enum values the code already uses ('final_1h') or
--               needs ('custom'). Without 'final_1h' every automatic reminder
--               insert has been failing.
--
-- Safe to re-run.
-- ============================================================

-- 1. Booking system switch (per school / client)
ALTER TABLE driving_school_config
  ADD COLUMN IF NOT EXISTS booking_system text NOT NULL DEFAULT 'agent';

DO $$ BEGIN
  ALTER TABLE driving_school_config
    ADD CONSTRAINT driving_school_config_booking_system_check
    CHECK (booking_system IN ('agent', 'instructor'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 2. Learner fields used by the Reports page
ALTER TABLE learners
  -- [{ "date": "2026-12-05", "from": "10:00", "to": "12:00", "text": "Friday morning" }, ...]
  ADD COLUMN IF NOT EXISTS preferred_slots jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- 'booked' (test_date holds the date) | 'not_booked' | NULL = not asked yet
  ADD COLUMN IF NOT EXISTS test_status text,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reviewed_by uuid,
  -- Set by the agent when a learner asks for something only the instructor can do
  ADD COLUMN IF NOT EXISTS attention_note text,
  ADD COLUMN IF NOT EXISTS attention_at timestamptz;

DO $$ BEGIN
  ALTER TABLE learners
    ADD CONSTRAINT learners_test_status_check
    CHECK (test_status IS NULL OR test_status IN ('booked', 'not_booked'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Licence: also record "applied, waiting" and "no licence yet"
ALTER TABLE learners DROP CONSTRAINT IF EXISTS learners_licence_type_check;
ALTER TABLE learners DROP CONSTRAINT IF EXISTS dental_patients_licence_type_check;
ALTER TABLE learners
  ADD CONSTRAINT learners_licence_type_check
  CHECK (licence_type IS NULL OR licence_type IN ('provisional', 'full', 'applied', 'none'));

CREATE INDEX IF NOT EXISTS idx_learners_account_created
  ON learners (account_id, created_at DESC);

-- 3. Reminders chosen by the instructor ('day_before' | 'morning' | 'two_hours' | 'manual')
ALTER TABLE lesson_reminders
  ADD COLUMN IF NOT EXISTS reminder_key text;

ALTER TYPE dental_reminder_type ADD VALUE IF NOT EXISTS 'final_1h';
ALTER TYPE dental_reminder_type ADD VALUE IF NOT EXISTS 'custom';
