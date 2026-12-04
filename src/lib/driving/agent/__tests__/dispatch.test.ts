import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

type Result = { data: unknown; error: unknown };

const h = vi.hoisted(() => {
  const state = {
    config: { data: { agent_enabled: true }, error: null } as Result,
    conv: { data: { ai_autoreply_disabled: false }, error: null } as Result,
    runAgentTurn: vi.fn(),
    send: vi.fn(),
  };
  const chain = (result: () => Result) => {
    const q: Record<string, unknown> = {};
    q.select = () => q;
    q.eq = () => q;
    q.maybeSingle = async () => result();
    q.insert = async () => ({ error: null });
    return q;
  };
  const db = {
    from: (table: string) =>
      table === 'driving_school_config'
        ? chain(() => state.config)
        : table === 'conversations'
          ? chain(() => state.conv)
          : chain(() => ({ data: { id: 'lrn_1' }, error: null })),
  };
  return { state, db };
});

vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => h.db }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  RATE_LIMITS: { aiAutoReplyAccount: {} },
}));
vi.mock('../engine', () => ({ runAgentTurn: h.state.runAgentTurn }));
vi.mock('../../config', () => ({ loadSchoolConfig: async () => ({ demo_mode: true }) }));
vi.mock('../../whatsapp-service', () => ({
  createWhatsAppService: () => ({ sendTextMessage: h.state.send }),
}));

// Loaded after the mocks are in place.
let mod: typeof import('../dispatch');
let dispatchInboundToDrivingAgent: typeof import('../dispatch').dispatchInboundToDrivingAgent;
beforeAll(async () => {
  mod = await import('../dispatch');
  ({ dispatchInboundToDrivingAgent } = mod);
});

const args = {
  accountId: 'acc',
  conversationId: 'conv',
  contactId: 'contact',
  phone: '4915112434981',
  text: 'Hello, can I book some classes today?',
  configOwnerUserId: 'owner',
};

beforeEach(() => {
  h.state.config = { data: { agent_enabled: true }, error: null };
  h.state.conv = { data: { ai_autoreply_disabled: false }, error: null };
  h.state.runAgentTurn.mockReset();
  h.state.send.mockReset();
  h.state.runAgentTurn.mockResolvedValue({ consumed: true, reply: 'Which language would you like to continue in?' });
});

describe('dispatchInboundToDrivingAgent', () => {
  it('runs the agent and sends its reply', async () => {
    const res = await dispatchInboundToDrivingAgent(args);
    expect(res).toEqual({ consumed: true, isDrivingAccount: true });
    expect(h.state.send).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Which language would you like to continue in?' }),
    );
  });

  it('stays quiet on a paused thread ("Take over" / handoff) without letting the generic AI in', async () => {
    h.state.conv = { data: { ai_autoreply_disabled: true }, error: null };
    const res = await dispatchInboundToDrivingAgent(args);
    expect(res).toEqual({ consumed: false, isDrivingAccount: true });
    expect(h.state.runAgentTurn).not.toHaveBeenCalled();
    expect(h.state.send).not.toHaveBeenCalled();
  });

  it('never hands a driving school to the generic assistant when the config read fails', async () => {
    h.state.config = { data: null, error: { message: 'connection reset' } };
    const res = await dispatchInboundToDrivingAgent(args);
    expect(res.isDrivingAccount).toBe(true);
    expect(h.state.runAgentTurn).not.toHaveBeenCalled();
  });

  it('lets other accounts through to the generic assistant', async () => {
    h.state.config = { data: { agent_enabled: false }, error: null };
    expect(await dispatchInboundToDrivingAgent(args)).toEqual({ consumed: false, isDrivingAccount: false });
    h.state.config = { data: null, error: null };
    expect(await dispatchInboundToDrivingAgent(args)).toEqual({ consumed: false, isDrivingAccount: false });
  });
});

describe('sends like a person', () => {
  it('sends each bubble in order', async () => {
    h.state.runAgentTurn.mockResolvedValue({
      consumed: true,
      reply: 'Ah, Tooting, we cover there loads. Have you got your provisional licence, or a full one?',
      replyParts: ['Ah, Tooting, we cover there loads.', 'Have you got your provisional licence, or a full one?'],
    });
    await dispatchInboundToDrivingAgent(args);
    expect(h.state.send.mock.calls.map((c: unknown[]) => (c[0] as { text: string }).text)).toEqual([
      'Ah, Tooting, we cover there loads.',
      'Have you got your provisional licence, or a full one?',
    ]);
  });

  it('typing time grows with length but stays within bounds', () => {
    expect(mod.typingDelayMs('Ok', true)).toBe(2500);
    expect(mod.typingDelayMs('x'.repeat(500), true)).toBe(8000);
    expect(mod.typingDelayMs('How old are you?', false)).toBeGreaterThanOrEqual(1200);
    expect(mod.typingDelayMs('x'.repeat(500), false)).toBe(4500);
  });
});

describe('burstState — answering several messages together', () => {
  const row = (sender_type: string, message_id: string, created_at: string, content_text: string | null, extra = {}) => ({
    sender_type,
    message_id,
    created_at,
    content_text,
    ...extra,
  });
  // newest first, like the query
  const rows = [
    row('customer', 'wamid.B', '2026-12-04T12:21:10+00:00', 'Hi'),
    row('customer', 'wamid.A', '2026-12-04T12:21:05+00:00', 'Hello, can I book some classes today?'),
    row('agent', 'wamid.Z', '2026-12-04T10:00:00+00:00', 'See you Friday'),
    row('customer', 'wamid.Y', '2026-12-04T09:59:00+00:00', 'Thanks'),
  ];

  it('an earlier message steps aside for a newer one', () => {
    expect(mod.burstState(rows, 'wamid.A')).toEqual({ superseded: true, earlier: [] });
  });

  it('the newest message answers everything since our last reply', () => {
    expect(mod.burstState(rows, 'wamid.B')).toEqual({
      superseded: false,
      earlier: ['Hello, can I book some classes today?'],
    });
  });

  it('two messages in the same second: exactly one of them answers', () => {
    const same = [
      row('customer', 'wamid.Q', '2026-12-04T12:00:00+00:00', 'one'),
      row('customer', 'wamid.P', '2026-12-04T12:00:00+00:00', 'two'),
    ];
    const answering = ['wamid.P', 'wamid.Q'].filter((id) => !mod.burstState(same, id).superseded);
    expect(answering).toHaveLength(1);
  });

  it('a button tap or our own reply does not count as a new message', () => {
    const withTap = [row('customer', 'wamid.T', '2026-12-04T12:22:00+00:00', 'Confirm', { interactive_reply_id: 'confirm_1' }), ...rows];
    expect(mod.burstState(withTap, 'wamid.B').superseded).toBe(false);
    const withReply = [row('agent', 'wamid.R', '2026-12-04T12:22:00+00:00', 'Hi!'), ...rows];
    expect(mod.burstState(withReply, 'wamid.B').superseded).toBe(false);
  });

  it('does nothing if the message is not found', () => {
    expect(mod.burstState(rows, 'wamid.missing')).toEqual({ superseded: false, earlier: [] });
  });
});
