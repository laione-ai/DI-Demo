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
let dispatchInboundToDrivingAgent: typeof import('../dispatch').dispatchInboundToDrivingAgent;
beforeAll(async () => {
  ({ dispatchInboundToDrivingAgent } = await import('../dispatch'));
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
