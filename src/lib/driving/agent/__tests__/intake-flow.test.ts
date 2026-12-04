import { describe, it, expect } from 'vitest';
import {
  getIntakeProgress,
  formatIntakeSection,
  isPlaceholderName,
  INTAKE_QUESTIONS,
  MAX_ASKS,
} from '../intake-flow';

const blank = { full_name: '+447700900301', name_confirmed: false };

const everything = {
  full_name: 'Ahmed',
  name_confirmed: true,
  language_confirmed: true,
  age: 24,
  postcode: 'EALING',
  licence_type: 'provisional' as const,
  experience_level: 'around 5 lessons',
  transmission_preference: 'manual' as const,
  goal: 'pass test',
  test_status: 'booked' as const,
  test_date: '2099-01-20',
  lessons_per_week: 2,
  preferred_days: ['friday'],
  preferred_times: ['evening'],
};

describe('getIntakeProgress — one question at a time', () => {
  it('asks which language to continue in first, and flags the first contact', () => {
    const p = getIntakeProgress(blank, 0);
    expect(p.next?.key).toBe('language');
    expect(p.firstContact).toBe(true);
    expect(p.complete).toBe(false);
  });

  it('walks the questions in script order as each answer is saved', () => {
    const order = INTAKE_QUESTIONS.map((q) => q.key);
    const learner: Record<string, unknown> = { ...blank };
    const seen: string[] = [];
    const answers: Record<string, Record<string, unknown>> = {
      language: { language_confirmed: true },
      full_name: { full_name: 'Ahmed Khan', name_confirmed: true },
      age: { age: 24 },
      postcode: { postcode: 'SW17' },
      licence: { licence_type: 'provisional' },
      transmission: { transmission_preference: 'manual' },
      experience: { experience_level: 'first time' },
      goal: { goal: 'pass test' },
      test: { test_status: 'not_booked' },
      frequency: { lessons_per_week: 2 },
      schedule: { preferred_days: ['friday'] },
    };
    for (let turn = 0; turn < 20; turn++) {
      const p = getIntakeProgress(learner, turn);
      if (!p.next) break;
      seen.push(p.next.key);
      Object.assign(learner, answers[p.next.key]);
    }
    expect(seen).toEqual(order);
    expect(getIntakeProgress(learner, 10).complete).toBe(true);
  });

  it("follows the school's order: language, name, age, area, licence, transmission, experience, goal, test, frequency, first lesson", () => {
    expect(INTAKE_QUESTIONS.map((q) => q.key)).toEqual([
      'language', 'full_name', 'age', 'postcode', 'licence', 'transmission', 'experience', 'goal', 'test', 'frequency', 'schedule',
    ]);
    expect(INTAKE_QUESTIONS.find((q) => q.key === 'full_name')?.example).toMatch(/licence or passport/);
  });

  it('every example asks exactly one question and reads like a text (no long dashes)', () => {
    for (const q of INTAKE_QUESTIONS) {
      expect((q.example.match(/\?/g) ?? []).length, q.key).toBe(1);
      expect(q.example, q.key).not.toMatch(/[—–]/);
    }
  });

  it('a booked test without a date gets a follow-up for the date; "not booked" or a date settles it', () => {
    const base = { ...everything, test_date: null };
    const p = getIntakeProgress({ ...base, test_status: 'booked' }, 6);
    expect(p.next?.key).toBe('test');
    expect(p.next?.example).toMatch(/when's the test/i);
    expect(getIntakeProgress({ ...base, test_status: 'not_booked' }, 6).complete).toBe(true);
    expect(getIntakeProgress({ ...base, test_status: 'booked', test_date: '2099-01-20' }, 6).complete).toBe(true);
    // gives up after two tries if they don't know the date
    expect(getIntakeProgress({ ...base, test_status: 'booked' }, 6, { test: MAX_ASKS }).complete).toBe(true);
  });

  it('skips questions the learner already answered up front (never re-asks)', () => {
    const p = getIntakeProgress(
      { ...blank, language_confirmed: true, full_name: 'Ahmed', name_confirmed: true, age: 24 },
      1,
    );
    expect(p.next?.key).toBe('postcode');
    expect(p.remaining).not.toContain('age');
    expect(p.remaining).not.toContain('full_name');
  });

  it('treats an unconfirmed or phone-number name as unanswered', () => {
    const base = { ...everything };
    expect(getIntakeProgress({ ...base, name_confirmed: false }, 3).next?.key).toBe('full_name');
    expect(getIntakeProgress({ ...base, full_name: '+447700900301' }, 3).next?.key).toBe('full_name');
  });

  it('is complete once everything is on file', () => {
    const p = getIntakeProgress(everything, 30);
    expect(p.complete).toBe(true);
    expect(p.next).toBeNull();
  });

  it(`gives up on a question after it has been asked ${MAX_ASKS} times (no loops)`, () => {
    const p = getIntakeProgress({ ...everything, age: null }, 8, { age: MAX_ASKS });
    expect(p.skipped).toContain('age');
    expect(p.complete).toBe(true);
    // one ask is not enough to skip
    expect(getIntakeProgress({ ...everything, age: null }, 8, { age: 1 }).next?.key).toBe('age');
  });

  it('handles a missing learner row', () => {
    expect(getIntakeProgress(null, 0).next?.key).toBe('language');
  });
});

describe('formatIntakeSection', () => {
  it('names exactly one current question and defers the rest', () => {
    const text = formatIntakeSection(getIntakeProgress({ ...blank, language_confirmed: true }, 1));
    expect(text).toContain('CURRENT QUESTION: Q2');
    expect(text).toContain('do NOT ask these now');
    expect(text).toContain('ONE QUESTION PER MESSAGE');
    expect(text).toContain('Never end the conversation or hand it off');
  });

  it('greets only on the first reply', () => {
    expect(formatIntakeSection(getIntakeProgress(blank, 0))).toContain('first reply');
    expect(formatIntakeSection(getIntakeProgress(blank, 2))).not.toContain('first reply');
  });

  it('once complete, tells the model to check real availability and not re-ask', () => {
    const text = formatIntakeSection(getIntakeProgress(everything, 9));
    expect(text).toContain('get_instructor_availability');
    expect(text).toContain('do NOT re-ask any intake question');
    expect(text).not.toContain('CURRENT QUESTION');
  });
});

describe('isPlaceholderName', () => {
  it('detects phone-number names', () => {
    expect(isPlaceholderName('+44 7700 900301')).toBe(true);
    expect(isPlaceholderName('Ahmed')).toBe(false);
    expect(isPlaceholderName(null)).toBe(true);
  });
});

describe('instructor booking system: at least 3 preferred dates/times', () => {
  const opts = { bookingSystem: 'instructor' as const, today: '2099-01-10' };
  const slot = (date: string) => ({ date, from: '10:00', to: null, text: null });

  it('asks for dated options instead of general days/times', () => {
    const p = getIntakeProgress({ ...everything, preferred_slots: [] }, 9, {}, opts);
    expect(p.next?.key).toBe('schedule');
    expect(p.next?.example).toContain('three options');
    expect(formatIntakeSection(p)).toContain('preferred_slots');
  });

  it('asks for the missing ones when they gave fewer than 3 (past ones do not count)', () => {
    const p = getIntakeProgress({ ...everything, preferred_slots: [slot('2099-01-11'), slot('2099-01-02')] }, 9, {}, opts);
    expect(p.next?.topic).toContain('2 more');
    const one = getIntakeProgress({ ...everything, preferred_slots: [slot('2099-01-11'), slot('2099-01-12')] }, 9, {}, opts);
    expect(one.next?.example).toContain('one more option');
  });

  it('is complete with 3 future options, and then tells the agent not to book', () => {
    const p = getIntakeProgress({ ...everything, preferred_slots: [slot('2099-01-11'), slot('2099-01-12'), slot('2099-01-13')] }, 9, {}, opts);
    expect(p.complete).toBe(true);
    const text = formatIntakeSection(p);
    expect(text).toContain('instructor books every lesson personally');
    expect(text).not.toContain('get_instructor_availability');
  });

  it('agent mode is unchanged: general days/times are enough', () => {
    expect(getIntakeProgress(everything, 9, {}, { bookingSystem: 'agent', today: '2099-01-10' }).complete).toBe(true);
  });
});
