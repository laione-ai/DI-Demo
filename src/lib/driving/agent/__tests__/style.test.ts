import { describe, it, expect } from 'vitest';
import {
  countQuestions,
  limitToOneQuestion,
  stripMarkdown,
  humanizeReply,
  replaceDashes,
  removeCliches,
  varyOpener,
  limitEmoji,
  isRepeat,
  splitIntoBubbles,
  dropName,
} from '../style';

describe('limitToOneQuestion', () => {
  it('leaves a single-question message alone', () => {
    const t = 'No worries at all! Are you after manual or automatic lessons?';
    expect(limitToOneQuestion(t)).toBe(t);
  });

  it('keeps only the first question when the model bundles several', () => {
    expect(
      limitToOneQuestion(
        'Great, thanks 😊 Could you tell me your postcode? And a little about your previous driving experience?',
      ),
    ).toBe('Great, thanks 😊 Could you tell me your postcode?');
  });

  it('keeps an emoji that belongs to the question', () => {
    expect(limitToOneQuestion('How old are you? 😊 And your postcode?')).toBe('How old are you? 😊');
  });

  it('ignores question marks inside URLs', () => {
    const t = 'Here you go: https://calendar.google.com/render?action=TEMPLATE&x=1 Anything else?';
    expect(countQuestions(t)).toBe(1);
    expect(limitToOneQuestion(t)).toBe(t);
  });

  it('leaves statements with no question alone', () => {
    expect(limitToOneQuestion('Lovely, you are all booked in!')).toBe('Lovely, you are all booked in!');
  });
});

describe('stripMarkdown / humanizeReply', () => {
  it('removes markdown WhatsApp would show literally', () => {
    expect(stripMarkdown('**Kevin** is free\n\n\n\n## Friday')).toBe('Kevin is free\n\nFriday');
  });

  it('applies every rule together', () => {
    expect(humanizeReply('**Perfect!** What is your full name? How old are you?')).toBe(
      'Perfect! What is your full name?',
    );
  });
});

// ---------------------------------------------------------------------------
// Reads like a person, not generated text (examples from real chats)
// ---------------------------------------------------------------------------

describe('long dashes', () => {
  it('becomes a full stop after a short lead-in, a comma inside a sentence', () => {
    expect(replaceDashes('Lovely, Harsha — the instructor will check the diary.')).toBe(
      'Lovely, Harsha. The instructor will check the diary.',
    );
    expect(replaceDashes('Hi! Sure — which classes would you like to book today?')).toBe(
      'Hi! Sure. Which classes would you like to book today?',
    );
    expect(replaceDashes("Kevin's free Friday at 3 or 4pm, or Saturday at 10 — any of those any good?")).toBe(
      "Kevin's free Friday at 3 or 4pm, or Saturday at 10, any of those any good?",
    );
  });

  it('keeps number ranges and drops a dangling dash', () => {
    expect(replaceDashes('Mornings 9–12 or 09:00 - 12:00 work')).toBe('Mornings 9–12 or 09:00 - 12:00 work');
    expect(replaceDashes('See you then —')).toBe('See you then');
  });
});

describe('stock phrases', () => {
  it('drops customer-service openers and closers', () => {
    expect(removeCliches('Certainly! How old are you?')).toBe('How old are you?');
    expect(removeCliches('Thank you for providing your postcode. Have you got a provisional licence?')).toBe(
      'Have you got a provisional licence?',
    );
    expect(removeCliches("You're all set. Is there anything else I can help you with?")).toBe("You're all set.");
    expect(removeCliches("I'd be happy to help! When would suit you?")).toBe('When would suit you?');
  });

  it('says "get in touch", not "reach out"', () => {
    expect(removeCliches('Thanks for reaching out! How old are you?')).toBe('Thanks for getting in touch! How old are you?');
    expect(removeCliches('Thanks so much for reaching out to LessonDesk!')).toBe('Thanks so much for getting in touch with LessonDesk!');
  });

  it('keeps the message if that is all there is', () => {
    expect(removeCliches('Absolutely!')).toBe('Absolutely!');
  });
});

describe('openers, names, emoji', () => {
  it('does not start with the same word as a recent message', () => {
    const prev = ['Lovely, have you got your provisional licence, or a full one?'];
    expect(varyOpener('Lovely. Are you after manual or automatic lessons?', prev)).toBe(
      'Are you after manual or automatic lessons?',
    );
    expect(varyOpener('Nice one. Are you after manual or automatic?', prev)).toBe('Nice one. Are you after manual or automatic?');
  });

  it('stops a run of praise openers', () => {
    const prev = ['Perfect, how old are you?', 'Brilliant, whereabouts do you live?'];
    expect(varyOpener('Great. Have you got your provisional licence?', prev)).toBe('Have you got your provisional licence?');
  });

  it('does not use their name in two messages running', () => {
    expect(dropName('How many lessons a week were you thinking, Harsha?', 'Harsha')).toBe(
      'How many lessons a week were you thinking?',
    );
    expect(dropName('Thanks Harsha, and how old are you?', 'Harsha')).toBe('Thanks, and how old are you?');
  });

  it('one emoji at most, none right after a message with one', () => {
    expect(limitEmoji('Hi 😊 thanks for getting in touch 🚗', [])).toBe('Hi 😊 thanks for getting in touch');
    expect(limitEmoji('Speak soon 😊', ['See you Friday 👍'])).toBe('Speak soon');
    expect(limitEmoji('👍', ['See you Friday 👍'])).toBe('👍');
  });
});

describe('humanizeReply with the chat so far', () => {
  it('turns the repeated closing line from a real chat into something a person would send', () => {
    const previous = [
      'Brilliant, have you already got a driving test booked?',
      'How many lessons a week were you thinking, Harsha?',
      'Lovely, Harsha — 2 lessons a week works well. The instructor will check the diary and confirm your lesson on WhatsApp shortly.',
    ];
    const next = humanizeReply(
      'Lovely, Harsha — the instructor will check the diary and confirm your lesson on WhatsApp shortly.',
      { previous, name: 'nanda harsha' },
    );
    expect(next).not.toMatch(/—/);
    expect(next).not.toMatch(/^Lovely/);
    // and the engine can tell it is a repeat
    expect(isRepeat(next, previous)).toBe(true);
  });

  it('leaves a short natural reply alone', () => {
    expect(humanizeReply('No worries, speak soon!', { previous: ['Sounds good, the instructor will message you.'] })).toBe(
      'No worries, speak soon!',
    );
    expect(isRepeat('No worries, speak soon!', ['No worries, speak soon!'])).toBe(false);
  });
});

describe('splitIntoBubbles', () => {
  it('sends separate paragraphs separately', () => {
    expect(splitIntoBubbles('Booked you in.\n\nSee you Friday')).toEqual(['Booked you in.', 'See you Friday']);
  });

  it('either keeps a reaction + question together or splits it cleanly', () => {
    const text = 'Ah, Tooting, we cover there loads. Have you got your provisional licence, or a full one?';
    const parts = splitIntoBubbles(text);
    expect(parts.join(' ')).toBe(text);
    expect(parts.length === 1 || (parts.length === 2 && parts[1].endsWith('?'))).toBe(true);
    expect(splitIntoBubbles(text)).toEqual(parts); // stable
  });

  it('keeps an emoji with the reaction it belongs to', () => {
    const parts = splitIntoBubbles('Hi! Thanks for getting in touch. 😊 Are you happy chatting in English?');
    if (parts.length === 2) expect(parts[0]).toMatch(/😊$/);
  });

  it('never splits a message with a link', () => {
    expect(splitIntoBubbles('Here you go. Add it to your calendar? https://example.com/a?b=1')).toHaveLength(1);
  });
});
