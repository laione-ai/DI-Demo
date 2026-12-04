// ============================================================
// Driving Agent — Webhook dispatch entry point.
//
// Called from process-webhook.ts when:
//   1. The message is free text (not an interactive button reply)
//   2. No Flow consumed it
//   3. No driving button handler consumed it
//
// Does an indexed early-exit if driving_school_config.agent_enabled is false.
// When isDrivingAccount is true, the generic AI auto-reply is suppressed —
// so whenever we can't tell for sure (a database error) we say true: a
// driving school must never fall through to the generic assistant.
//
// Honours the inbox's per-thread pause: after "Take over", or after a
// handoff, the agent stays quiet on that conversation until "Resume AI".
//
// Paced like a person: the learner's message is marked read with
// "typing…" straight away; we wait a few seconds in case they send more
// (then answer everything in one reply instead of one bot reply per
// message), and each bubble goes out after a typing time that fits its
// length. Set DRIVING_AGENT_INSTANT=true to switch the pauses off.
// ============================================================

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { runAgentTurn } from './engine';
import type { AgentContext } from './types';

export interface DispatchArgs {
  accountId: string;
  conversationId: string;
  contactId: string;
  phone: string;
  text: string;
  configOwnerUserId: string;
  waMessageId?: string;
}

export interface DispatchResult {
  consumed: boolean;
  isDrivingAccount: boolean;
}

/** How long to wait for follow-up messages before answering. */
export const BURST_WAIT_MS = 4000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function humanTiming(): boolean {
  return process.env.NODE_ENV !== 'test' && process.env.DRIVING_AGENT_INSTANT !== 'true';
}

/**
 * Roughly how long a person would take to type this. For the first bubble
 * it's measured from when their message arrived (time spent thinking
 * counts); for later bubbles, from the previous one.
 */
export function typingDelayMs(text: string, first: boolean): number {
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
  return first ? clamp(1500 + text.length * 35, 2500, 8000) : clamp(600 + text.length * 30, 1200, 4500);
}

export interface ConversationRow {
  sender_type: string;
  content_text: string | null;
  message_id: string | null;
  created_at: string;
  interactive_reply_id?: string | null;
}

/**
 * Given the latest messages in the chat, work out whether a newer message
 * from the learner has arrived since `waMessageId` (then that one answers),
 * and which earlier messages of theirs are still unanswered (to answer
 * together with this one).
 */
export function burstState(rows: ConversationRow[], waMessageId: string): { superseded: boolean; earlier: string[] } {
  const key = (r: ConversationRow): [number, string] => [Date.parse(r.created_at), r.message_id ?? ''];
  const after = (a: ConversationRow, b: ConversationRow) => {
    const [ta, ia] = key(a);
    const [tb, ib] = key(b);
    return ta > tb || (ta === tb && ia > ib);
  };
  const mine = rows.find((r) => r.message_id === waMessageId);
  if (!mine) return { superseded: false, earlier: [] };

  const fromLearner = (r: ConversationRow) => r.sender_type === 'customer' && !r.interactive_reply_id;
  const superseded = rows.some((r) => r !== mine && fromLearner(r) && after(r, mine));

  const ordered = [...rows].sort((a, b) => (after(a, b) ? 1 : after(b, a) ? -1 : 0));
  const earlier: string[] = [];
  for (let i = ordered.indexOf(mine) - 1; i >= 0; i--) {
    const r = ordered[i];
    if (r.sender_type !== 'customer') break; // we (or the instructor) replied after this
    if (fromLearner(r) && r.content_text?.trim()) earlier.unshift(r.content_text.trim());
  }
  return { superseded, earlier };
}

async function loadBurst(db: ReturnType<typeof supabaseAdmin>, conversationId: string, waMessageId: string) {
  const { data, error } = await db
    .from('messages')
    .select('sender_type, content_text, message_id, created_at, interactive_reply_id')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(20);
  if (error || !data) {
    if (error) console.warn('[driving agent] could not check for follow-up messages:', error);
    return { superseded: false, earlier: [] };
  }
  return burstState(data as ConversationRow[], waMessageId);
}

/**
 * Entry point for the driving instructor WhatsApp AI booking agent.
 */
export async function dispatchInboundToDrivingAgent(
  args: DispatchArgs,
): Promise<DispatchResult> {
  const {
    accountId,
    conversationId,
    contactId,
    phone,
    text,
    configOwnerUserId,
    waMessageId,
  } = args;

  if (!text.trim()) return { consumed: false, isDrivingAccount: false };

  const db = supabaseAdmin();

  // 1. Feature flag check
  const { data: config, error: configErr } = await db
    .from('driving_school_config')
    .select('agent_enabled')
    .eq('account_id', accountId)
    .maybeSingle();

  if (configErr) {
    console.error('[driving agent] could not read driving_school_config:', configErr);
    return { consumed: false, isDrivingAccount: true };
  }
  if (!config?.agent_enabled) return { consumed: false, isDrivingAccount: false };

  // 1b. Paused on this thread ("Take over" in the inbox, or a handoff)?
  const { data: conv, error: convErr } = await db
    .from('conversations')
    .select('ai_autoreply_disabled')
    .eq('id', conversationId)
    .maybeSingle();
  if (convErr) console.error('[driving agent] could not read conversation pause flag:', convErr);
  if (conv?.ai_autoreply_disabled) return { consumed: false, isDrivingAccount: true };

  // 2. Rate limit check
  const rateCheck = checkRateLimit(
    `driving-agent:${accountId}`,
    RATE_LIMITS.aiAutoReplyAccount,
  );

  if (!rateCheck.success) {
    console.warn(`[driving agent] account ${accountId} hit rate limit`);
    return { consumed: false, isDrivingAccount: true };
  }

  // 3. Run turn
  try {
    const startedAt = Date.now();
    const timing = humanTiming();
    const { loadSchoolConfig } = await import('../config');
    const { createWhatsAppService } = await import('../whatsapp-service');
    const schoolConfig = await loadSchoolConfig(db, accountId, configOwnerUserId);
    const waService = createWhatsAppService(db, schoolConfig.demo_mode);

    // A real inbound WhatsApp message (not a reaction routed in as text).
    const inboundId = waMessageId?.startsWith('wamid.') ? waMessageId : null;
    const typing = () => (inboundId && waService.showTyping ? waService.showTyping({ accountId, messageId: inboundId }) : null);

    // Read it, start "typing…", and give them a moment to finish their thought.
    await typing();
    let inbound = text;
    if (inboundId && timing) {
      await sleep(BURST_WAIT_MS);
      const burst = await loadBurst(db, conversationId, inboundId);
      if (burst.superseded) {
        // They sent another message; that one answers them all together.
        return { consumed: true, isDrivingAccount: true };
      }
      if (burst.earlier.length) inbound = [...burst.earlier, text].join('\n');
    }

    const ctx: AgentContext = {
      accountId,
      conversationId,
      contactId,
      phone,
      configOwnerUserId,
    };

    const result = await runAgentTurn(
      db,
      ctx,
      inbound,
      waMessageId ?? `unknown_${Date.now()}`,
    );

    if (!result.consumed) return { consumed: false, isDrivingAccount: true };

    // 4. Send reply via WhatsApp, bubble by bubble, at a human pace
    const parts = (result.replyParts?.length ? result.replyParts : [result.reply ?? '']).filter((p) => p.trim());
    if (parts.length) {
      for (let i = 0; i < parts.length; i++) {
        if (timing) {
          if (i === 0) {
            await sleep(Math.max(0, typingDelayMs(parts[i], true) - (Date.now() - startedAt)));
          } else {
            await typing();
            await sleep(typingDelayMs(parts[i], false));
          }
        }
        await waService.sendTextMessage({ accountId, phone, text: parts[i] });
      }

      // Log message
      const { data: learner } = await db
        .from('learners')
        .select('id')
        .eq('account_id', accountId)
        .eq('phone', phone)
        .maybeSingle();

      await db.from('driving_message_log').insert({
        account_id: accountId,
        learner_id: learner?.id ?? null,
        direction: 'outbound',
        message_type: 'text',
        content: parts.join('\n\n'),
        mock_mode: schoolConfig.demo_mode,
      });
    }

    return { consumed: true, isDrivingAccount: true };
  } catch (err) {
    console.error('[driving agent] dispatch failed:', err);
    return { consumed: false, isDrivingAccount: true };
  }
}
