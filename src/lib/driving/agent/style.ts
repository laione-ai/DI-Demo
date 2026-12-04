// ============================================================
// Driving Agent — Reply style guard.
//
// The prompt asks the model to text like a person: short, plain,
// one question at a time. Models drift, so this runs on every reply
// before it is sent and enforces what can be enforced in code:
//
//   - at most ONE question per message (anything after the first
//     question is dropped — it gets asked on a later turn)
//   - no markdown that WhatsApp would show literally (**bold**, # headings)
//   - no long dashes (the clearest sign of generated text): a comma or
//     a full stop instead, number ranges like 9–12 are kept
//   - no customer-service stock phrases ("Certainly!", "I hope this helps")
//   - not the learner's name in two messages running
//   - not the same opening word as the last few messages, and not a third
//     "Lovely/Perfect/Great…" opener in a row
//   - at most one emoji (none if the last message had one), at most one "!"
//
// It also spots a reply that repeats something already said, and can
// split "reaction + question" into two bubbles the way people text.
// ============================================================

const URL_RE = /https?:\/\/\S+/g;
const HAS_URL = /https?:\/\//;
const EMOJI_RE = /\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})*(?:‍\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})*)*/gu;
/** Marks a spot whose next letter should become a capital. */
const CAP = '\u0000';

export interface StyleContext {
  /** The agent's previous messages in this chat, oldest first. */
  previous?: string[];
  /** The learner's name on file (a phone number is ignored). */
  name?: string | null;
}

/** Count question marks outside URLs. */
export function countQuestions(text: string): number {
  return (text.replace(URL_RE, '').match(/\?/g) ?? []).length;
}

/**
 * Keep everything up to and including the first question; drop the rest.
 * Question marks inside URLs are ignored. Text with 0–1 questions is unchanged.
 */
export function limitToOneQuestion(text: string): string {
  if (countQuestions(text) <= 1) return text;

  // Mask URLs (same length, no '?') so indexes line up with the original.
  const masked = text.replace(URL_RE, (url) => 'x'.repeat(url.length));
  const first = masked.indexOf('?');
  if (first === -1) return text;

  // Keep closing quotes/brackets and emoji that belong to the question ("…time? 😊").
  const hug = /^(?:["')\]]|[ \t]?(?:\p{Extended_Pictographic}️?)+)*/u.exec(text.slice(first + 1));
  const end = first + 1 + (hug ? hug[0].length : 0);
  return text.slice(0, end).trimEnd();
}

/** Remove markdown WhatsApp would display literally, and tidy whitespace. */
export function stripMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function applyCaps(text: string): string {
  return text.replace(new RegExp(`${CAP}\\s*(\\p{Ll})`, 'gu'), (_m, c: string) => c.toUpperCase()).replaceAll(CAP, '');
}

/**
 * Replace long dashes used as punctuation. After a short lead-in
 * ("Lovely, Harsha — the instructor…") it becomes a full stop; inside a
 * longer sentence, a comma. Number ranges (9–12, 09:00 - 12:00) are kept.
 */
export function replaceDashes(text: string): string {
  const out = text.replace(/[ \t]*[—–][ \t]*|[ \t]+-[ \t]+/g, (m: string, offset: number, whole: string) => {
    const before = whole.slice(0, offset);
    const after = whole.slice(offset + m.length);
    const prev = before.slice(-1);
    const next = after.slice(0, 1);
    if (/\d/.test(prev) && /\d/.test(next)) return m; // a range
    if (!next || next === '\n') return ''; // dangling at the end
    if (!prev || prev === '\n') return ''; // at the start of a line
    if (/[,.!?;:]/.test(prev)) return ' ';
    const clause = before.split(/[.!?\n]/).pop() ?? '';
    const words = clause.trim().split(/\s+/).filter(Boolean).length;
    return words <= 3 ? `. ${CAP}` : ', ';
  });
  return applyCaps(out);
}

const CLICHE_OPENER =
  /^\s*(?:certainly|absolutely|of course|great question|good question|i understand|understood|thank you for (?:providing|sharing|confirming|letting me know|your (?:message|reply|response))[^.!?]*|thanks for (?:providing|sharing|confirming)[^.!?]*)\s*[,.!]+\s*/i;

const CLICHE_SENTENCES = [
  /\s*is there anything else (?:i can|you(?:'d| would) like me to) help(?: you)? with\s*\?/gi,
  /\s*i hope (?:this|that) helps\s*[.!]*/gi,
  /\s*please (?:don't|do not) hesitate to [^.!?]*[.!?]*/gi,
  /\s*feel free to reach out[^.!?]*[.!?]*/gi,
  /\s*i(?:'d| would) be (?:happy|glad|delighted) to help(?: you)?(?: with that)?\s*(?:[.!]+|$)/gi,
  /\s*please note(?: that)?[^.!?]*[.!]*/gi,
];

/** Drop customer-service stock phrases (only when something is left). */
export function removeCliches(text: string): string {
  // "reach out (to)" → "get in touch (with)", the way people in the UK say it
  let out = text.replace(/\b(reach|reaching|reached)\s+out(\s+to\b)?/gi, (m, verb: string, to?: string) => {
    const base = { reach: 'get', reaching: 'getting', reached: 'got' }[verb.toLowerCase() as 'reach'] ?? 'get';
    const word = verb[0] === verb[0].toUpperCase() ? base[0].toUpperCase() + base.slice(1) : base;
    return `${word} in touch${to ? ' with' : ''}`;
  });
  const opened = out.replace(CLICHE_OPENER, CAP);
  if (/\p{L}/u.test(opened.replace(CAP, ''))) out = applyCaps(opened);
  for (const re of CLICHE_SENTENCES) {
    const cut = out.replace(re, '');
    if (/\p{L}/u.test(cut)) out = cut;
  }
  return out.trim();
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** First name worth addressing someone by, or null for a phone number / blank. */
export function firstNameOf(name: string | null | undefined): string | null {
  if (!name || /^\+?[\d\s\-()]+$/.test(name.trim())) return null;
  const first = name.trim().split(/\s+/)[0];
  return first && first.length >= 2 ? first : null;
}

/** Take out "…, Harsha?" / "Thanks Harsha," / "Harsha, …" (used when they were just named). */
export function dropName(text: string, name: string): string {
  const n = escapeRe(name);
  const out = text
    .replace(new RegExp(`,\\s*${n}(?=\\s*[.!?,]|\\s*$)`, 'gi'), '')
    .replace(
      new RegExp(`\\b(hi|hey|hiya|hello|thanks|thank you|cheers|ok|okay|great|lovely|perfect|nice one|brilliant|no worries)\\s+${n}\\b`, 'gi'),
      '$1',
    )
    .replace(new RegExp(`^\\s*${n}\\s*[,!.]\\s*`, 'i'), CAP);
  return applyCaps(out);
}

const ACKS = [
  'nice one', 'no worries', 'no problem', 'got it', 'sounds good', 'thank you', 'great stuff', 'lovely stuff',
  'ah nice', 'oh nice', 'ah ok', 'ah okay', 'all good',
  'lovely', 'brilliant', 'perfect', 'great', 'awesome', 'amazing', 'fantastic', 'wonderful', 'excellent', 'nice',
  'cool', 'thanks', 'cheers', 'noted', 'sure', 'okay', 'ok', 'right', 'alright', 'ah', 'oh', 'super', 'fab', 'ace',
];

/** The acknowledgement a message opens with ("Lovely", "Nice one"…), or null. */
export function openerOf(text: string): string | null {
  const head = text.trim().split(/[,.!?\n—–]/)[0].trim().toLowerCase();
  return ACKS.includes(head) ? head : null;
}

/**
 * Drop the opening acknowledgement when it repeats one of the last few
 * messages, or when the last two messages also opened with one.
 */
export function varyOpener(text: string, previous: string[], name?: string | null): string {
  const opener = openerOf(text);
  if (!opener) return text;
  const recent = previous.slice(-3).map(openerOf);
  const firstWord = (o: string | null) => (o ? o.split(' ')[0] : null);
  const repeated = recent.some((o) => firstWord(o) === firstWord(opener));
  const praiseRun = recent.length >= 2 && recent.slice(-2).every((o) => o !== null);
  if (!repeated && !praiseRun) return text;

  const n = name ? `(?:,?\\s*${escapeRe(name)})?` : '';
  const stripped = text.replace(new RegExp(`^\\s*${escapeRe(opener)}${n}\\s*[,.!]*\\s*`, 'i'), CAP);
  return /\p{L}/u.test(stripped) ? applyCaps(stripped) : text;
}

/** At most one emoji, and none straight after a message that had one. */
export function limitEmoji(text: string, previous: string[]): string {
  const last = previous[previous.length - 1] ?? '';
  const allowed = new RegExp(EMOJI_RE.source, 'u').test(last) ? 0 : 1;
  let kept = 0;
  const out = text
    .replace(EMOJI_RE, (e) => (kept++ < allowed ? e : ''))
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([.,!?])/g, '$1')
    .trim();
  return /\S/.test(out) ? out : text;
}

/** At most one exclamation mark; later ones become full stops. */
export function limitExclamations(text: string): string {
  let seen = false;
  return text.replace(/!+/g, () => {
    if (seen) return '.';
    seen = true;
    return '!';
  });
}

function tidy(text: string): string {
  const out = text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([.,!?])/g, '$1')
    .replace(/([.!?])[.,]+/g, '$1')
    .replace(/,([.!?])/g, '$1')
    .replace(/^[\s,.]+/, '')
    .trim();
  return out.charAt(0).toUpperCase() + out.slice(1);
}

/** Apply every style rule to a model-written reply. */
export function humanizeReply(text: string, ctx: StyleContext = {}): string {
  if (!text) return text;
  const previous = ctx.previous ?? [];
  const name = firstNameOf(ctx.name);

  let out = stripMarkdown(text);
  out = replaceDashes(out);
  out = removeCliches(out);
  out = limitToOneQuestion(out);
  if (name && previous.slice(-1).some((p) => new RegExp(`\\b${escapeRe(name)}\\b`, 'i').test(p))) {
    const without = dropName(out, name);
    if (/\p{L}/u.test(without)) out = without;
  }
  out = varyOpener(out, previous, name);
  out = limitEmoji(out, previous);
  out = limitExclamations(out);
  return tidy(out);
}

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(EMOJI_RE, ' ')
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Does this reply mostly repeat something already sent? (Short replies like
 * "No worries!" may repeat naturally, so only 5+ words count.)
 */
export function isRepeat(reply: string, previous: string[]): boolean {
  const a = new Set(wordsOf(reply));
  if (a.size < 5) return false;
  return previous.some((p) => {
    const b = new Set(wordsOf(p));
    let shared = 0;
    for (const w of a) if (b.has(w)) shared++;
    return shared / a.size >= 0.85;
  });
}

/** Cheap, stable hash so the same text always splits the same way. */
function hash(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/**
 * Split a reply into WhatsApp bubbles the way people text: separate
 * paragraphs always go separately; a short reaction followed by a
 * question goes as two bubbles about half the time.
 */
export function splitIntoBubbles(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const paras = trimmed.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  if (paras.length > 1) return paras.length > 3 ? [...paras.slice(0, 2), paras.slice(2).join('\n\n')] : paras;
  if (HAS_URL.test(trimmed)) return [trimmed];

  // an emoji right after the reaction stays with it ("…in touch. 😊" | "Are you…?")
  const m = /^(.{2,80}?[.!](?:[ \t]*\p{Extended_Pictographic}\uFE0F?)*)\s+([^.!?\n]+\?\s*(?:\p{Extended_Pictographic}\uFE0F?)?)$/u.exec(trimmed);
  if (m && !m[1].includes('?') && hash(trimmed) % 2 === 0) return [m[1].trim(), m[2].trim()];
  return [trimmed];
}
