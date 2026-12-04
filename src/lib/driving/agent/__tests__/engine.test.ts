import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AgentSession } from '../../types';
import type { ToolCallingMessage, ToolCallingResult } from '../types';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  session: null as unknown as Record<string, unknown> | null,
  generate: vi.fn(),
  completed: 0,
  bookingSystem: 'agent' as 'agent' | 'instructor',
}));

vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: vi.fn(async () => ({
    provider: 'openai',
    apiKey: 'k',
    model: 'm',
    handoffAgentId: null,
  })),
}));

vi.mock('../providers', () => ({ generateWithTools: h.generate }));

vi.mock('../../config', async () => {
  const actual = await vi.importActual<typeof import('../../config')>('../../config');
  return {
    ...actual,
    loadSchoolConfig: vi.fn(async () => ({
      id: 'cfg',
      account_id: 'acc',
      user_id: 'usr',
      school_name: 'LessonDesk Driving School',
      school_phone: null,
      school_address: 'Ealing, London',
      school_timezone: 'Europe/London',
      default_lesson_minutes: 60,
      demo_mode: true,
      agent_enabled: true,
      booking_system: h.bookingSystem,
    })),
  };
});

vi.mock('../../whatsapp-service', () => ({ createWhatsAppService: vi.fn(() => ({})) }));

vi.mock('../../lesson-service', async () => {
  const actual = await vi.importActual<typeof import('../../lesson-service')>('../../lesson-service');
  return {
    ...actual,
    countCompletedLessons: vi.fn(async () => ({ completedInDb: 0, baseCompleted: 0, totalCompleted: 0 })),
  };
});

// In-memory session store (the real session module talks to Supabase).
vi.mock('../session', () => ({
  loadActiveSession: vi.fn(async () => (h.session && !h.session.completed_at ? h.session : null)),
  createSession: vi.fn(async (_db: unknown, accountId: string, phone: string) => {
    h.session = {
      id: 'sess_1',
      account_id: accountId,
      phone,
      state: 'awaiting_intent',
      slots: {},
      messages: [],
      turn_count: 0,
      last_message_id: null,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      completed_at: null,
      learner_id: null,
    };
    return h.session;
  }),
  updateSession: vi.fn(async (_db: unknown, _id: string, updates: Record<string, unknown>) => {
    Object.assign(h.session as object, updates);
  }),
  completeSession: vi.fn(async (_db: unknown, _id: string, state: string) => {
    (h.session as Record<string, unknown>).state = state;
    (h.session as Record<string, unknown>).completed_at = new Date().toISOString();
  }),
  isSessionExpired: () => false,
  isMessageAlreadyProcessed: (s: { last_message_id: string | null }, id: string) => s.last_message_id === id,
}));

import { runAgentTurn } from '../engine';

/** In-memory learner + generic chainable Supabase mock. */
function makeDb(learner: Record<string, unknown>): SupabaseClient {
  const from = (table: string) => {
    const proxy: object = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            const data =
              table === 'learners' ? learner : table === 'instructors' || table === 'lessons' ? [] : null;
            return (resolve: (v: unknown) => void) => resolve({ data, error: null, count: 0 });
          }
          if (prop === 'update' || prop === 'insert') {
            return (payload: Record<string, unknown>) => {
              if (table === 'learners') Object.assign(learner, payload);
              return proxy;
            };
          }
          return () => proxy;
        },
      },
    );
    return proxy;
  };
  return { from } as unknown as SupabaseClient;
}

const ctx = {
  accountId: 'acc',
  conversationId: 'conv',
  contactId: 'contact',
  phone: '+447700900301',
  configOwnerUserId: 'usr',
};

function freshLearner(): Record<string, unknown> {
  return {
    id: 'lrn_1',
    account_id: 'acc',
    phone: ctx.phone,
    full_name: ctx.phone, // WhatsApp-only: name is just the number
    name_confirmed: false,
    lessons_completed: 0,
    preferred_days: [],
    preferred_times: [],
    preferred_language: 'en',
  };
}

const text = (t: string): ToolCallingResult => ({ text: t, toolCalls: [], usage: null, done: true });
const toolCall = (name: string, args: Record<string, unknown>, id = 'call_1'): ToolCallingResult => ({
  text: '',
  toolCalls: [{ id, name, arguments: args }],
  usage: null,
  done: false,
});

const system = (m: ToolCallingMessage[]) => m[0].content ?? '';
const questionOf = (m: ToolCallingMessage[]) =>
  /CURRENT QUESTION: (Q\d+)/.exec(system(m))?.[1] ?? (system(m).includes('All intake details are on file') ? 'DONE' : '?');
const last = (m: ToolCallingMessage[]) => m[m.length - 1];

let n = 0;
const nextId = () => `wamid.${++n}`;

beforeEach(() => {
  h.bookingSystem = 'agent';
  h.session = null;
  h.generate.mockReset();
  n = 0;
});

// ---------------------------------------------------------------------------
// The script, end to end
// ---------------------------------------------------------------------------

describe('runAgentTurn — the Ahmed script, one question per message', () => {
  it('asks the intake questions one at a time, in order, never repeating, never handing off', async () => {
    // A stand-in for the model: saves whatever the learner just answered, then
    // replies with a marker for the question the prompt says is current.
    // (This tests the engine + prompt plumbing, not the real LLM.)
    const savedFor: Array<[string, Record<string, unknown>]> = [
      ['English is fine', { preferred_language: 'English' }],
      ["It's Ahmed Khan", { full_name: 'Ahmed Khan' }],
      ["I'm 24", { age: 24 }],
      ['SW17', { postcode: 'SW17' }],
      ['Provisional', { licence_type: 'provisional' }],
      ['Manual', { transmission_preference: 'manual' }],
      ['few lessons', { experience_level: 'a few lessons, not driven for 6 months' }],
      ['pass my test', { goal: 'pass the driving test' }],
      ["it's booked", { test_status: 'booked' }],
      ['20th of January', { test_status: 'booked', test_date: '2099-01-20' }],
      ['Two a week', { lessons_per_week: 2 }],
      ['Weekday evenings', { preferred_days: ['friday'], preferred_times: ['evening'] }],
    ];

    h.generate.mockImplementation(async (_provider: string, args: { messages: ToolCallingMessage[] }) => {
      const msgs = args.messages;
      const tail = last(msgs);
      if (tail.role === 'user') {
        const hit = savedFor.find(([needle]) => (tail.content ?? '').includes(needle));
        if (hit) return toolCall('update_learner_profile', hit[1]);
      }
      const followUp = system(msgs).includes("When's the test?") ? '_DATE' : '';
      return text(`ASK_${questionOf(msgs)}${followUp}`);
    });

    const db = makeDb(freshLearner());

    const learnerMessages = [
      "Hi, I'm looking for driving lessons. Can you give me some information?",
      'English is fine.',
      "It's Ahmed Khan",
      "I'm 24",
      'SW17, Tooting',
      'Provisional',
      'Manual please',
      "I've had a few lessons before, but I haven't driven for about six months.",
      'I want to pass my test',
      "Yes, it's booked",
      'The 20th of January',
      'Two a week',
      'Weekday evenings would be best, preferably Friday.',
      'Friday at 6pm works for me',
    ];

    const replies: string[] = [];
    for (const msg of learnerMessages) {
      const res = await runAgentTurn(db, ctx, msg, nextId());
      expect(res.handedOff, `handed off on: "${msg}"`).toBeFalsy();
      replies.push(res.reply ?? '');
    }

    expect(replies).toEqual([
      'ASK_Q1', // greeting + which language?
      'ASK_Q2', // full name as on licence / passport
      'ASK_Q3', // age
      'ASK_Q4', // where they live
      'ASK_Q5', // provisional or full licence
      'ASK_Q6', // manual or automatic
      'ASK_Q7', // driving experience so far
      'ASK_Q8', // goal
      'ASK_Q9', // test coming up, and when?
      'ASK_Q9_DATE', // said "booked" without a date → asks for the date
      'ASK_Q10', // lessons per week
      'ASK_Q11', // dates / times for the first lesson
      'ASK_DONE', // all on file → check availability, offer slots
      'ASK_DONE', // stays there — never re-asks intake
    ]);
    expect(h.session?.turn_count).toBe(14);
    expect(h.session?.completed_at).toBeNull();
  });

  it('strips extra questions the model bundles into one message', async () => {
    h.generate.mockResolvedValue(
      text('Great, thanks! Could you tell me your postcode? And a little about your driving experience?'),
    );
    const res = await runAgentTurn(makeDb(freshLearner()), ctx, 'Hi', nextId());
    expect(res.reply).toBe('Great, thanks! Could you tell me your postcode?');
  });

  it('moves on after a question has been dodged twice instead of looping', async () => {
    h.generate.mockImplementation(async (_p: string, args: { messages: ToolCallingMessage[] }) =>
      text(`ASK_${questionOf(args.messages)}`),
    );
    const db = makeDb(freshLearner());
    const replies: string[] = [];
    for (const msg of ['Hi', 'hmm', 'not sure', 'ok']) {
      replies.push((await runAgentTurn(db, ctx, msg, nextId())).reply ?? '');
    }
    expect(replies).toEqual(['ASK_Q1', 'ASK_Q1', 'ASK_Q2', 'ASK_Q2']);
  });
});

describe('runAgentTurn — never repeats itself', () => {
  it('asks the model again when it repeats an earlier message, and falls back to a short sign-off', async () => {
    const said = 'The instructor will check the diary and message you to confirm.';
    let retryReply = 'No worries, speak soon!';
    h.generate.mockImplementation(async (_p: string, args: { messages: ToolCallingMessage[] }) =>
      system(args.messages).includes('you already sent the learner this earlier') ? text(retryReply) : text(said),
    );
    const db = makeDb(freshLearner());
    expect((await runAgentTurn(db, ctx, 'Wednesday at 6pm', nextId())).reply).toBe(said);
    expect((await runAgentTurn(db, ctx, 'ok', nextId())).reply).toBe('No worries, speak soon!');

    retryReply = said; // the model insists
    const third = (await runAgentTurn(db, ctx, 'thanks', nextId())).reply;
    expect(third).not.toBe(said);
    expect(['No worries, speak soon!', 'Cool, speak soon 👍', 'Sounds good. Any questions, just message here.', '👍']).toContain(third);
  });

  it('cleans long dashes and stock phrases out of what the model wrote', async () => {
    h.generate.mockResolvedValue(text('Certainly! Lovely — how old are you?'));
    const res = await runAgentTurn(makeDb(freshLearner()), ctx, 'Hi', nextId());
    expect(res.reply).toBe('Lovely. How old are you?');
    expect(res.replyParts?.join(' ')).toBe(res.reply);
  });
});

// ---------------------------------------------------------------------------
// Hand-offs
// ---------------------------------------------------------------------------

describe('runAgentTurn — hand-offs', () => {
  it('ignores a model-initiated transfer when the learner did not ask for a person', async () => {
    h.generate.mockImplementation(async (_p: string, args: { messages: ToolCallingMessage[] }) =>
      last(args.messages).role === 'user'
        ? toolCall('transfer_to_human', { reason: "can't find a slot" })
        : text('Let me keep helping — which evening works best?'),
    );

    const res = await runAgentTurn(makeDb(freshLearner()), ctx, 'Weekday evenings, preferably Friday', nextId());

    expect(res.handedOff).toBeFalsy();
    expect(res.reply).toBe('Let me keep helping, which evening works best?'); // long dash cleaned up
    expect(h.session?.completed_at).toBeNull();
  });

  it('does hand off when the learner explicitly asks for a person, and always sends a message', async () => {
    h.generate.mockImplementation(async () => toolCall('transfer_to_human', { reason: 'learner asked' }));

    const res = await runAgentTurn(makeDb(freshLearner()), ctx, 'Can I speak to a real person please?', nextId());

    expect(res.handedOff).toBe(true);
    expect(res.reply).toMatch(/pass you over/i);
    expect(h.session?.state).toBe('handed_off');
  });

  it('does not hand off when a learner asks for a test they are not eligible for', async () => {
    h.generate.mockImplementation(async (_p: string, args: { messages: ToolCallingMessage[] }) => {
      const prompt = system(args.messages);
      // The model sees the database verdict directly in its prompt.
      expect(prompt).toContain('NOT ELIGIBLE');
      expect(prompt).toContain("LATEST MESSAGE IS ABOUT A DRIVING TEST");
      return text('Our policy requires at least 5 lessons before a test — currently 0. Shall I book lessons?');
    });

    const res = await runAgentTurn(makeDb(freshLearner()), ctx, 'I want to book my driving test', nextId());
    expect(res.handedOff).toBeFalsy();
    expect(res.reply).toContain('at least 5 lessons');
  });
});

// ---------------------------------------------------------------------------
// Failures must not kill the conversation
// ---------------------------------------------------------------------------

describe('runAgentTurn — failures', () => {
  it('retries once on a transient LLM error and carries on normally', async () => {
    h.generate
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(text('Hey! Thanks for getting in touch 😊'));

    const res = await runAgentTurn(makeDb(freshLearner()), ctx, 'Hi', nextId());

    expect(h.generate).toHaveBeenCalledTimes(2);
    expect(res.handedOff).toBeFalsy();
    expect(res.reply).toContain('Thanks for getting in touch');
  });

  it('apologises (no hand-off) when the LLM fails, and keeps the conversation intact for a retry', async () => {
    h.generate.mockRejectedValue(new Error('provider down'));

    const res = await runAgentTurn(makeDb(freshLearner()), ctx, 'Hi', nextId());

    expect(res.handedOff).toBeFalsy();
    expect(res.reply).toMatch(/didn't come through/i);
    expect(h.session?.completed_at).toBeNull();
    expect(h.session?.messages).toEqual([]); // nothing half-saved
    expect((h.session?.slots as { llm_failures?: number }).llm_failures).toBe(1);
  });

  it('only hands off after 3 failed turns in a row — and a success resets the count', async () => {
    const db = makeDb(freshLearner());

    h.generate.mockRejectedValue(new Error('provider down'));
    expect((await runAgentTurn(db, ctx, 'Hi', nextId())).handedOff).toBeFalsy();
    expect((await runAgentTurn(db, ctx, 'Hi?', nextId())).handedOff).toBeFalsy();

    // success in between resets the counter
    h.generate.mockReset();
    h.generate.mockResolvedValue(text('Hey! 😊'));
    expect((await runAgentTurn(db, ctx, 'Hello', nextId())).handedOff).toBeFalsy();
    expect((h.session?.slots as { llm_failures?: number }).llm_failures).toBe(0);

    // three in a row now hands off
    h.generate.mockReset();
    h.generate.mockRejectedValue(new Error('provider down'));
    expect((await runAgentTurn(db, ctx, 'a', nextId())).handedOff).toBeFalsy();
    expect((await runAgentTurn(db, ctx, 'b', nextId())).handedOff).toBeFalsy();
    const third = await runAgentTurn(db, ctx, 'c', nextId());
    expect(third.handedOff).toBe(true);
    expect(third.reply).toMatch(/trouble on my end/i);
  });

  it('forces a plain-text reply instead of handing off when the model keeps calling tools', async () => {
    h.generate.mockImplementation(async (_p: string, args: { messages: ToolCallingMessage[] }) =>
      system(args.messages).includes('FINAL INSTRUCTION')
        ? text('Let me check Friday evenings for you 📅')
        : toolCall('list_instructors', {}, `call_${Math.random()}`),
    );

    const res = await runAgentTurn(makeDb(freshLearner()), ctx, 'Weekday evenings, preferably Friday', nextId());

    expect(res.handedOff).toBeFalsy();
    expect(res.reply).toBe('Let me check Friday evenings for you 📅');
  });

  it('forces a reply when the model returns an empty message (instead of staying silent)', async () => {
    h.generate
      .mockResolvedValueOnce(text(''))
      .mockResolvedValueOnce(text('Sorry about that — which days suit you best?'));

    const res = await runAgentTurn(makeDb(freshLearner()), ctx, 'Hi', nextId());

    expect(res.reply).toBe('Sorry about that. Which days suit you best?'); // long dash cleaned up
    expect(res.handedOff).toBeFalsy();
  });

  it('never sends empty history to the model (Anthropic rejects empty text blocks)', async () => {
    h.session = {
      id: 'sess_1',
      account_id: 'acc',
      phone: ctx.phone,
      state: 'collecting_info',
      slots: {},
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: '' }, // a past empty reply
        { role: 'user', content: 'Hello?' },
        { role: 'assistant', content: 'Hey! 😊' },
      ],
      turn_count: 2,
      last_message_id: 'old',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      completed_at: null,
      learner_id: 'lrn_1',
    } satisfies Partial<AgentSession> as unknown as Record<string, unknown>;

    let seen: ToolCallingMessage[] = [];
    h.generate.mockImplementation(async (_p: string, args: { messages: ToolCallingMessage[] }) => {
      seen = args.messages;
      return text('ok');
    });

    await runAgentTurn(makeDb(freshLearner()), ctx, 'English is fine', nextId());

    expect(seen.filter((m) => m.role !== 'system').every((m) => (m.content ?? '').trim() !== '')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Instructor booking system: the agent collects, the instructor books
// ---------------------------------------------------------------------------

describe('runAgentTurn — instructor booking system', () => {
  it('gives the model no booking tools and tells it the instructor books', async () => {
    h.bookingSystem = 'instructor';
    h.generate.mockResolvedValue(text('Lovely! Have you had any lessons before?'));
    await runAgentTurn(makeDb(freshLearner()), ctx, 'Hi, I want lessons', nextId());
    const args = h.generate.mock.calls[0][1] as { tools: Array<{ name: string }>; messages: ToolCallingMessage[] };
    const names = args.tools.map((t) => t.name);
    expect(names).not.toContain('create_booking');
    expect(names).not.toContain('get_instructor_availability');
    expect(names).not.toContain('reschedule_booking');
    expect(names).toContain('note_for_instructor');
    expect(system(args.messages)).toContain('instructor checks the diary and books every lesson personally');
    expect(system(args.messages)).toMatch(/TODAY: \w+day,? \d+ \w+ \d{4}/);
  });

  it('a booking call slipped in by the model is refused by the server', async () => {
    h.bookingSystem = 'instructor';
    h.generate
      .mockResolvedValueOnce(toolCall('create_booking', { instructor_id: 'Kevin', date: '2099-01-05', time: '10:00' }))
      .mockResolvedValueOnce(text("Thanks! I'll pass that to Kevin and he'll confirm shortly."));
    const res = await runAgentTurn(makeDb(freshLearner()), ctx, 'Book me Monday 10am', nextId());
    const second = h.generate.mock.calls[1][1] as { messages: ToolCallingMessage[] };
    const toolMsg = second.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('instructor books, moves and cancels lessons personally');
    expect(res.reply).toContain('Kevin');
  });

  it('saves the 3 preferred dates/times the learner gives', async () => {
    h.bookingSystem = 'instructor';
    const learner = freshLearner();
    h.generate
      .mockResolvedValueOnce(toolCall('update_learner_profile', {
        preferred_slots: [
          { date: '2099-01-05', from: '10:00', text: 'Monday 10am' },
          { date: '2099-01-06', from: '17:00', to: '20:00', text: 'Tuesday evening' },
          { date: 'bad', from: '25:00' },
          { date: '2099-01-07', from: '9:30' },
        ],
      }))
      .mockResolvedValueOnce(text('Perfect, thanks!'));
    await runAgentTurn(makeDb(learner), ctx, 'Monday 10, Tuesday evening or Wednesday 9:30', nextId());
    expect(learner.preferred_slots).toEqual([
      { date: '2099-01-05', from: '10:00', to: null, text: 'Monday 10am' },
      { date: '2099-01-06', from: '17:00', to: '20:00', text: 'Tuesday evening' },
      { date: '2099-01-07', from: '09:30', to: null, text: null },
    ]);
  });
});
