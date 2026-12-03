import { describe, it, expect } from 'vitest';
import { buildReminderText } from '../whatsapp-service';

const base = { tz: 'Europe/London', learnerName: 'Amy', instructorName: 'Kevin', lessonType: 'driving lesson', dateStr: 'Friday 5 December', timeStr: '10:47' };
const now = new Date('2099-12-04T09:00:00Z'); // Fri 4 Dec 2099, 09:00 UK

describe('buildReminderText — wording follows the real time until the lesson', () => {
  it('2 hours before: "starts in 2 hours"', () => {
    expect(buildReminderText({ ...base, startsAt: '2099-12-04T11:00:00Z', now })).toContain('starts in 2 hours');
  });
  it('later today / tomorrow / another day', () => {
    expect(buildReminderText({ ...base, startsAt: '2099-12-04T16:00:00Z', now })).toContain('today at 10:47');
    expect(buildReminderText({ ...base, startsAt: '2099-12-05T10:47:00Z', now })).toContain('tomorrow (Friday 5 December) at 10:47');
    expect(buildReminderText({ ...base, startsAt: '2099-12-09T10:47:00Z', now })).toContain('on Friday 5 December at 10:47');
  });
});
