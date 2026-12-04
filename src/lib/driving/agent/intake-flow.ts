// ============================================================
// Driving Agent — Intake script progress (one question at a time).
//
// The new-client enquiry is a queue of single questions. Each reply
// from the agent asks exactly ONE of them — the first one whose
// answer is not yet on file — the way a person texting would.
//
// Progress is worked out deterministically from the learner row in
// the database, so the model never has to guess where it is:
//
//    1  language       which language to continue in      (+ greeting)
//    2  full_name      exactly as on their licence / passport
//    3  age
//    4  postcode       where they live (postcode or area)
//    5  licence        provisional / full (or applied / none)
//    6  transmission   manual / automatic
//    7  experience     driving / learning experience so far
//    8  goal           build confidence / gain experience / pass the test
//    9  test           test coming up? when? (a "yes" with no date gets a
//                      follow-up for the date — it drives priority in Reports)
//   10  frequency      lessons per week
//   11  schedule       preferred dates / times for the first lesson
//                      (instructor booking: at least 3 options)
//   →  complete       agent booking:      check real availability and offer slots
//                      instructor booking: thank them; the instructor confirms
//
// Example wordings are written the way a person texts (no long dashes,
// no "please provide"); the model is told to vary them.
//
// Safety valve: if the same question has already been asked
// MAX_ASKS times in this session and still isn't on file (the
// learner dodged it, or the model forgot to save it), it is skipped
// so the conversation can never loop on one question.
// ============================================================

import type { Learner, BookingSystem, PreferredSlot } from '../types';

export type IntakeQuestionKey =
  | 'language'
  | 'full_name'
  | 'age'
  | 'postcode'
  | 'licence'
  | 'transmission'
  | 'experience'
  | 'goal'
  | 'test'
  | 'frequency'
  | 'schedule';

export interface IntakeQuestion {
  key: IntakeQuestionKey;
  /** 1-based position in the script. */
  number: number;
  /** What we are trying to find out (for the model). */
  topic: string;
  /** One natural way to ask it. The model should vary the wording. */
  example: string;
  /** Which `update_learner_profile` field(s) the answer goes in. */
  saveAs: string;
}

/** How many times one question may be asked in a session before we move on. */
export const MAX_ASKS = 2;

export const INTAKE_QUESTIONS: readonly IntakeQuestion[] = [
  {
    key: 'language',
    number: 1,
    topic:
      'which language they would like to carry on in ' +
      '(if they wrote in a language other than English, ask in that language whether they would like to carry on in it)',
    example: "Are you happy chatting in English, or is there another language you'd prefer?",
    saveAs: 'preferred_language (e.g. "English", "Polish", "Urdu")',
  },
  {
    key: 'full_name',
    number: 2,
    topic:
      'their full name exactly as it appears on their driving licence or passport (government record). ' +
      'A WhatsApp display name, nickname or first name on its own is not enough',
    example: 'Can I take your full name, as it is on your driving licence or passport?',
    saveAs: 'full_name (the full legal name they give)',
  },
  {
    key: 'age',
    number: 3,
    topic: 'their age',
    example: 'And how old are you?',
    saveAs: 'age',
  },
  {
    key: 'postcode',
    number: 4,
    topic: 'where they live (postcode or area)',
    example: 'Whereabouts do you live? Just the postcode or area is fine.',
    saveAs: 'postcode (their postcode, or the area if that is all they give)',
  },
  {
    key: 'licence',
    number: 5,
    topic: 'whether they hold a provisional or a full driving licence',
    example: 'Have you got your provisional licence, or a full one?',
    saveAs: 'licence_type ("provisional", "full", "applied" if waiting for it, or "none")',
  },
  {
    key: 'transmission',
    number: 6,
    topic: 'whether they want lessons in a manual or an automatic car',
    example: 'Are you after manual or automatic lessons?',
    saveAs: 'transmission_preference ("manual" or "automatic")',
  },
  {
    key: 'experience',
    number: 7,
    topic: 'their driving / learning experience so far (lessons taken, practice, how recently)',
    example: 'Have you done any driving before, or would this be your first time?',
    saveAs: 'experience_level (e.g. "first time", "about 5 lessons, not driven for 6 months")',
  },
  {
    key: 'goal',
    number: 8,
    topic: 'what they want from the lessons: to build confidence, to gain experience, or to pass the driving test',
    example: 'Is it mainly to build your confidence, get more experience, or pass your test?',
    saveAs: 'goal (e.g. "build confidence", "gain experience", "pass the driving test", or their own words)',
  },
  {
    key: 'test',
    number: 9,
    topic: 'whether they have a driving test coming up, and when it is scheduled',
    example: 'Have you got a test booked yet, and if so when is it?',
    saveAs:
      'test_status ("booked" with test_date YYYY-MM-DD, worked out from TODAY, or "not_booked")',
  },
  {
    key: 'frequency',
    number: 10,
    topic: 'how many lessons a week they would like',
    example: 'How many lessons a week were you thinking?',
    saveAs: 'lessons_per_week',
  },
  {
    key: 'schedule',
    number: 11,
    topic: 'which dates and times would suit them for their first lesson',
    example: 'When would suit you for your first lesson?',
    saveAs: 'preferred_days and/or preferred_times',
  },
];

/** Asked when they said a test is booked but didn't give the date. */
const TEST_DATE_FOLLOW_UP: Pick<IntakeQuestion, 'topic' | 'example' | 'saveAs'> = {
  topic: 'the date of their driving test (they said they have one booked, but the date is not on file)',
  example: "When's the test?",
  saveAs: 'test_status "booked" and test_date (YYYY-MM-DD, worked out from TODAY)',
};

export interface IntakeProgress {
  /** The single question to ask next, or null when intake is complete. */
  next: IntakeQuestion | null;
  /** Every question still unanswered, in script order (excluding skipped ones). */
  remaining: IntakeQuestionKey[];
  /** Questions given up on after MAX_ASKS attempts. */
  skipped: IntakeQuestionKey[];
  /** True once everything needed to offer slots is on file. */
  complete: boolean;
  /** True on the very first reply of a conversation (greet before asking). */
  firstContact: boolean;
  /** Which booking system the school uses. */
  bookingSystem?: BookingSystem;
}

type LearnerLike = Partial<
  Pick<
    Learner,
    | 'full_name'
    | 'name_confirmed'
    | 'age'
    | 'postcode'
    | 'licence_type'
    | 'experience_level'
    | 'transmission_preference'
    | 'goal'
    | 'lessons_per_week'
    | 'preferred_days'
    | 'preferred_times'
    | 'language_confirmed'
    | 'test_status'
    | 'test_date'
    | 'preferred_slots'
  >
>;

/** In instructor-review booking, how many preferred dates/times we collect. */
export const REQUIRED_PREFERRED_SLOTS = 3;

/** The schedule question when the instructor books (needs exact dates + times). */
const INSTRUCTOR_SCHEDULE: IntakeQuestion = {
  key: 'schedule',
  number: 11,
  topic: 'at least three dates and times that would suit them for their first lesson',
  example:
    "When would suit you for your first lesson? If you can give me three options that'd be great, just in case one's taken.",
  saveAs:
    'preferred_slots — ALL options so far, each { date: YYYY-MM-DD, from: HH:MM, to: HH:MM or omit, text: their words }. ' +
    'Work out real dates from TODAY (e.g. "this Friday"). For a part of day use a range: morning 09:00–12:00, afternoon 12:00–17:00, evening 17:00–20:00.',
};

export interface IntakeOptions {
  /** Which booking system the school uses (default 'agent'). */
  bookingSystem?: BookingSystem;
  /** Today in the school's timezone, YYYY-MM-DD (to ignore past preferences). */
  today?: string;
}

/** Preferred slots that are still in the future (today counts). */
export function futurePreferredSlots(
  slots: PreferredSlot[] | null | undefined,
  today?: string,
): PreferredSlot[] {
  return (Array.isArray(slots) ? slots : []).filter(
    (s) => !!s && typeof s.date === 'string' && (!today || s.date >= today),
  );
}

export type IntakeAskCounts = Partial<Record<IntakeQuestionKey, number>>;

/** A name that is really just the learner's phone number. */
export function isPlaceholderName(name: string | null | undefined): boolean {
  if (!name) return true;
  return /^\+?[\d\s\-()]+$/.test(name.trim());
}

/** Is the answer to this question already on file? */
function isAnswered(key: IntakeQuestionKey, l: LearnerLike, opts: IntakeOptions = {}): boolean {
  switch (key) {
    case 'language':
      return !!l.language_confirmed;
    case 'full_name':
      return !isPlaceholderName(l.full_name) && !!l.name_confirmed;
    case 'age':
      return !!l.age;
    case 'postcode':
      return !!l.postcode;
    case 'licence':
      return !!l.licence_type;
    case 'transmission':
      return !!l.transmission_preference;
    case 'experience':
      return !!l.experience_level;
    case 'goal':
      return !!l.goal;
    case 'test':
      // "booked" alone isn't enough — we need the date for priority
      return !!l.test_date || l.test_status === 'not_booked';
    case 'frequency':
      return !!l.lessons_per_week;
    case 'schedule':
      if (opts.bookingSystem === 'instructor') {
        return futurePreferredSlots(l.preferred_slots, opts.today).length >= REQUIRED_PREFERRED_SLOTS;
      }
      return (l.preferred_days?.length ?? 0) > 0 || (l.preferred_times?.length ?? 0) > 0;
  }
}

/**
 * Work out the next single question to ask.
 *
 * @param learner    The learner row (null when none exists yet).
 * @param turnCount  Number of agent replies already sent in this session.
 * @param asked      How many times each question has been asked in this session.
 */
export function getIntakeProgress(
  learner: LearnerLike | null | undefined,
  turnCount: number,
  asked: IntakeAskCounts = {},
  opts: IntakeOptions = {},
): IntakeProgress {
  const l = learner ?? {};
  const instructorMode = opts.bookingSystem === 'instructor';
  const remaining: IntakeQuestionKey[] = [];
  const skipped: IntakeQuestionKey[] = [];

  for (const q of INTAKE_QUESTIONS) {
    if (isAnswered(q.key, l, opts)) continue;
    if ((asked[q.key] ?? 0) >= MAX_ASKS) {
      skipped.push(q.key);
      continue;
    }
    remaining.push(q.key);
  }

  let next = remaining.length
    ? INTAKE_QUESTIONS.find((q) => q.key === remaining[0]) ?? null
    : null;

  if (next?.key === 'test' && l.test_status === 'booked') {
    next = { ...next, ...TEST_DATE_FOLLOW_UP };
  }

  if (next?.key === 'schedule' && instructorMode) {
    const have = futurePreferredSlots(l.preferred_slots, opts.today).length;
    next = have > 0
      ? {
          ...INSTRUCTOR_SCHEDULE,
          topic: `${REQUIRED_PREFERRED_SLOTS - have} more preferred date/time option(s) (they have given ${have} so far)`,
          example:
            have === REQUIRED_PREFERRED_SLOTS - 1
              ? 'Could you give me one more option, just in case?'
              : 'Have you got a couple of other times that would work too?',
        }
      : INSTRUCTOR_SCHEDULE;
  }

  return {
    next,
    remaining,
    skipped,
    complete: next === null,
    firstContact: turnCount <= 0,
    bookingSystem: opts.bookingSystem ?? 'agent',
  };
}

/**
 * Render the "what to ask next" block for the system prompt.
 */
export function formatIntakeSection(p: IntakeProgress): string {
  const lines: string[] = [];

  lines.push('INTAKE PROGRESS (worked out from the database — trust it over your own guess):');

  if (p.next) {
    const later = p.remaining.slice(1);
    lines.push(`CURRENT QUESTION: Q${p.next.number} of ${INTAKE_QUESTIONS.length} — ${p.next.topic}`);
    lines.push(`Example wording (vary it, don't copy it every time): "${p.next.example}"`);
    lines.push(`When they answer, save it with \`update_learner_profile\` → ${p.next.saveAs}.`);
    if (later.length) {
      lines.push(`Still to come LATER, one per message (do NOT ask these now): ${later.join(', ')}.`);
    }
    lines.push('');
    lines.push('WHAT TO DO THIS TURN:');
    if (p.firstContact) {
      lines.push(
        '- This is your first reply. Say hi the way a person would ("Hi! Thanks for getting in touch", "Hiya, thanks for your message"), ' +
          'then ask the current question. Two short sentences at most.',
      );
    } else {
      lines.push(
        '- Only react to what they said if a person naturally would (a few words, e.g. "Ah, Tooting, we cover there loads"). ' +
          'Often just ask the next thing. Never a stock "Great, thanks!" and never the same opening word as your last message.',
      );
    }
    lines.push(
      '- If their message already answers the current question or any later ones, call `update_learner_profile` FIRST ' +
        'with everything they gave you. The system will then move you on to whatever is still missing — ask only that.',
    );
    lines.push(
      '- If they asked you something (prices, areas, how it works…), answer it in a sentence first, then ask the current question.',
    );
  } else if (p.bookingSystem === 'instructor') {
    lines.push('All intake details are on file ✅ — do NOT re-ask any intake question.');
    lines.push(
      'This school\'s instructor books every lesson personally. Do NOT offer, check or book times yourself. ' +
        'If you haven\'t already, thank them and let them know the instructor will check the diary and message them to confirm. ' +
        'Say that ONCE. If they then just say ok / thanks / alright, reply with a few friendly words ("No worries, speak soon!") ' +
        'and never repeat the "instructor will confirm" message. ' +
        'If they give new or different dates/times, save the full updated list in preferred_slots. ' +
        'If they ask about something else (prices, areas, how it works), answer it.',
    );
  } else {
    lines.push('All intake details are on file ✅ — do NOT re-ask any intake question.');
    lines.push(
      'Save any new day/time preferences with `update_learner_profile`, then call `list_instructors` and ' +
        '`get_instructor_availability` (matching their transmission, area and preferred days/times) and suggest ' +
        'two or three REAL open slots in one natural sentence, ending with one question (e.g. "Would any of those work?"). ' +
        'Book only after they clearly pick one. If they are asking about something else (reschedule, cancel, test, FAQ), handle that instead.',
    );
  }

  if (p.skipped.length) {
    lines.push(`(Skipped after asking twice — don't ask again unless they bring it up: ${p.skipped.join(', ')}.)`);
  }

  lines.push('');
  lines.push(
    'ONE QUESTION PER MESSAGE: every message you send contains at most one question mark. ' +
      'Never bundle questions, never send a list of things to fill in. ' +
      'Never end the conversation or hand it off part-way through intake.',
  );

  return lines.join('\n');
}
