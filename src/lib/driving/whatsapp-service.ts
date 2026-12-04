// ============================================================
// Driving School — WhatsApp Service.
//
// Dual-mode service (real Meta API vs mock console log) for
// driving lesson notifications and reminders.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import type { LessonWithLearner, DrivingSchoolConfig, LessonReminder } from './types';
import { DRIVING_BUTTON_IDS } from './types';
import { formatInSchoolTimezone } from './config';

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export interface DrivingWhatsAppService {
  sendInteractiveButtons(params: {
    accountId: string;
    phone: string;
    bodyText: string;
    buttons: Array<{ id: string; title: string }>;
    headerText?: string;
    footerText?: string;
  }): Promise<{ success: boolean; messageId?: string; error?: string }>;

  sendTextMessage(params: {
    accountId: string;
    phone: string;
    text: string;
  }): Promise<{ success: boolean; messageId?: string; error?: string }>;

  sendReaction(params: {
    accountId: string;
    phone: string;
    targetMessageId: string;
    emoji: string;
  }): Promise<{ success: boolean; error?: string }>;

  /** Mark the learner's message as read and show "typing…" (no-op in demo mode). */
  showTyping?(params: { accountId: string; messageId: string }): Promise<{ success: boolean; error?: string }>;
}

export class MockWhatsAppService implements DrivingWhatsAppService {
  constructor(private db: SupabaseClient) {}

  async sendInteractiveButtons(params: {
    accountId: string;
    phone: string;
    bodyText: string;
    buttons: Array<{ id: string; title: string }>;
    headerText?: string;
    footerText?: string;
  }) {
    console.log(`[driving][mock] Interactive to ${params.phone}:`, params.bodyText, params.buttons);
    return { success: true, messageId: `mock_btn_${Date.now()}` };
  }

  async sendTextMessage(params: { accountId: string; phone: string; text: string }) {
    console.log(`[driving][mock] Text to ${params.phone}:`, params.text);
    return { success: true, messageId: `mock_txt_${Date.now()}` };
  }

  async sendReaction(params: { accountId: string; phone: string; targetMessageId: string; emoji: string }) {
    console.log(`[driving][mock] Reaction ${params.emoji} to ${params.targetMessageId}`);
    return { success: true };
  }

  async showTyping(params: { accountId: string; messageId: string }) {
    console.log(`[driving][mock] Typing… for ${params.messageId}`);
    return { success: true };
  }
}

export class RealWhatsAppService implements DrivingWhatsAppService {
  constructor(private db: SupabaseClient) {}

  async sendInteractiveButtons(params: {
    accountId: string;
    phone: string;
    bodyText: string;
    buttons: Array<{ id: string; title: string }>;
    headerText?: string;
    footerText?: string;
  }) {
    try {
      const { resolveConversationByPhone } = await import('@/lib/whatsapp/resolve-conversation');
      const { sendMessageToConversation } = await import('@/lib/whatsapp/send-message');

      // Throws SendMessageError on a bad phone / missing WhatsApp config.
      const resolved = await resolveConversationByPhone(this.db, params.accountId, params.phone);

      const result = await sendMessageToConversation(this.db, params.accountId, {
        conversationId: resolved.conversationId,
        messageType: 'interactive',
        contentText: params.bodyText,
        interactivePayload: {
          kind: 'buttons',
          body: params.bodyText,
          header: params.headerText,
          footer: params.footerText,
          buttons: params.buttons.map((b) => ({ id: b.id, title: b.title })),
        },
      });

      return { success: true, messageId: result.whatsappMessageId };
    } catch (err) {
      console.error('[driving] sendInteractiveButtons error:', err);
      return { success: false, error: errorMessage(err, 'Send error') };
    }
  }

  async sendTextMessage(params: { accountId: string; phone: string; text: string }) {
    try {
      const { resolveConversationByPhone } = await import('@/lib/whatsapp/resolve-conversation');
      const { sendMessageToConversation } = await import('@/lib/whatsapp/send-message');

      const resolved = await resolveConversationByPhone(this.db, params.accountId, params.phone);

      const result = await sendMessageToConversation(this.db, params.accountId, {
        conversationId: resolved.conversationId,
        messageType: 'text',
        contentText: params.text,
      });

      return { success: true, messageId: result.whatsappMessageId };
    } catch (err) {
      console.error('[driving] sendTextMessage error:', err);
      return { success: false, error: errorMessage(err, 'Send error') };
    }
  }

  async sendReaction(params: { accountId: string; phone: string; targetMessageId: string; emoji: string }) {
    try {
      const { sendReactionMessage } = await import('@/lib/whatsapp/meta-api');
      const { decrypt } = await import('@/lib/whatsapp/encryption');
      const { sanitizePhoneForMeta } = await import('@/lib/whatsapp/phone-utils');

      const { data: config } = await this.db
        .from('whatsapp_config')
        .select('phone_number_id, access_token')
        .eq('account_id', params.accountId)
        .maybeSingle();

      if (!config) return { success: false, error: 'No WhatsApp config' };

      await sendReactionMessage({
        phoneNumberId: config.phone_number_id,
        accessToken: decrypt(config.access_token),
        to: sanitizePhoneForMeta(params.phone),
        targetMessageId: params.targetMessageId,
        emoji: params.emoji,
      });

      return { success: true };
    } catch (err) {
      console.error('[driving] sendReaction error:', err);
      return { success: false, error: errorMessage(err, 'Reaction error') };
    }
  }

  async showTyping(params: { accountId: string; messageId: string }) {
    try {
      const { sendTypingIndicator } = await import('@/lib/whatsapp/meta-api');
      const { decrypt } = await import('@/lib/whatsapp/encryption');

      const { data: config } = await this.db
        .from('whatsapp_config')
        .select('phone_number_id, access_token')
        .eq('account_id', params.accountId)
        .maybeSingle();

      if (!config) return { success: false, error: 'No WhatsApp config' };

      await sendTypingIndicator({
        phoneNumberId: config.phone_number_id,
        accessToken: decrypt(config.access_token),
        messageId: params.messageId,
      });
      return { success: true };
    } catch (err) {
      // Cosmetic only — never let it stop the reply.
      console.warn('[driving] showTyping failed:', err);
      return { success: false, error: errorMessage(err, 'Typing error') };
    }
  }
}

export function createWhatsAppService(
  db: SupabaseClient,
  demoMode: boolean = true,
): DrivingWhatsAppService {
  return demoMode ? new MockWhatsAppService(db) : new RealWhatsAppService(db);
}

/**
 * Send a lesson reminder message via WhatsApp.
 */
export async function sendLessonReminder(
  db: SupabaseClient,
  waService: DrivingWhatsAppService,
  lesson: LessonWithLearner,
  reminder: LessonReminder,
  config: DrivingSchoolConfig,
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  const learner = lesson.learner;
  const instructor = lesson.instructor;
  const tz = config.school_timezone || 'Europe/London';

  const dateStr = formatInSchoolTimezone(lesson.starts_at, tz, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
  const timeStr = formatInSchoolTimezone(lesson.starts_at, tz, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const instructorName = instructor?.full_name ?? 'your instructor';
  const learnerName = learner?.full_name?.split(' ')[0] ?? 'there';
  const lessonType = lesson.lesson_type === 'mock_test' ? 'Driving Mock Test' : 'driving lesson';

  const bodyText = buildReminderText({
    startsAt: lesson.starts_at,
    tz,
    learnerName,
    instructorName,
    lessonType,
    dateStr,
    timeStr,
  });

  const buttons = [
    { id: DRIVING_BUTTON_IDS.CONFIRM, title: 'Confirm ✅' },
    { id: DRIVING_BUTTON_IDS.RESCHEDULE, title: 'Reschedule 📅' },
    { id: DRIVING_BUTTON_IDS.CANCEL, title: 'Cancel ❌' },
  ];

  return waService.sendInteractiveButtons({
    accountId: config.account_id,
    phone: learner.phone,
    bodyText,
    buttons,
    headerText: '🚗 Driving Lesson Reminder',
    footerText: config.school_name,
  });
}

/**
 * Reminder wording based on how far away the lesson actually is, so it is
 * right for any reminder time (12h / 1h automatic ones, or the day-before /
 * morning-of / 2-hours-before ones an instructor picks on the Reports page).
 */
export function buildReminderText(p: {
  startsAt: string;
  tz: string;
  learnerName: string;
  instructorName: string;
  lessonType: string;
  dateStr: string;
  timeStr: string;
  now?: Date;
}): string {
  const now = p.now ?? new Date();
  const dayKey = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: p.tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const start = new Date(p.startsAt);
  const minutesAway = Math.round((start.getTime() - now.getTime()) / 60000);
  const today = dayKey(now);
  const tomorrow = dayKey(new Date(now.getTime() + 24 * 3600 * 1000));
  const lessonDay = dayKey(start);

  if (minutesAway <= 150 && lessonDay === today) {
    const hours = Math.floor(minutesAway / 60);
    const mins = minutesAway % 60;
    const away =
      minutesAway <= 0 ? 'now'
        : hours === 0 ? `in ${mins} minutes`
        : mins < 10 ? `in ${hours} hour${hours > 1 ? 's' : ''}`
        : `in ${hours}h ${mins}m`;
    return (
      `Hi ${p.learnerName}! 🚗 Your ${p.lessonType} with ${p.instructorName} starts ${away}, at ${p.timeStr}.\n\n` +
      `See you soon!`
    );
  }

  const when =
    lessonDay === today ? `today at ${p.timeStr}`
      : lessonDay === tomorrow ? `tomorrow (${p.dateStr}) at ${p.timeStr}`
      : `on ${p.dateStr} at ${p.timeStr}`;
  return (
    `Hi ${p.learnerName}! 🚗 Just a reminder about your ${p.lessonType} with ${p.instructorName} ${when}.\n\n` +
    `Please confirm you'll be there, or let us know if you need to change it.`
  );
}
