import { describe, expect, it } from '@jest/globals';
import { weekdayMismatches } from '../weekday-check.js';

// Friday 4 December 2026 — the day the eval caught "Monday, December 8th".
const today = new Date('2026-12-04T09:32:00Z');

describe('weekdayMismatches', () => {
  it('flags a weekday that is wrong for its date (the bug the eval caught)', () => {
    expect(weekdayMismatches('Lena is free on Monday, December 8th from 8:00 AM.', today)).toEqual([
      '"Monday, December 8th" is a Tuesday (2026-12-08)',
    ]);
  });

  it('accepts correct weekdays in the formats the agent and the confirmation card use', () => {
    const text = [
      'Your lesson is on **Monday, December 7, 2026** at 8:00 AM.',
      'Book this lesson: tutor t1, subject s1, Wed, 16 Dec 2026 15:00:00 GMT.',
      'Date & Time: Wednesday, 16 December 2026 at 15:00 UTC',
      'or Friday 2026-12-11.',
    ].join('\n');
    expect(weekdayMismatches(text, today)).toEqual([]);
  });

  it('flags day-first and ISO dates too', () => {
    expect(weekdayMismatches('Wednesday, 11 Dec 2026 and Monday 2026-12-08', today)).toEqual([
      '"Wednesday, 11 Dec 2026" is a Friday (2026-12-11)',
      '"Monday 2026-12-08" is a Tuesday (2026-12-08)',
    ]);
  });

  it('infers next year for a date without a year just after New Year', () => {
    const lateDecember = new Date('2026-12-28T12:00:00Z');
    expect(weekdayMismatches('See you on Friday, January 1!', lateDecember)).toEqual([]);
    expect(weekdayMismatches('See you on Thursday, January 1!', lateDecember)).toEqual([
      '"Thursday, January 1" is a Friday (2027-01-01)',
    ]);
  });

  it('takes the closest year for a past date without a year (a lesson last July)', () => {
    // Seen in eval:plan: "Saturday, Jul 18" was right for 2026, not a Sunday in 2027.
    expect(weekdayMismatches('Saturday, Jul 18, 13:00 UTC — CONFIRMED', today)).toEqual([]);
    expect(weekdayMismatches('Sunday, Jul 18', today)).toEqual([
      '"Sunday, Jul 18" is a Saturday (2026-07-18)',
    ]);
  });

  it('ignores text without a weekday next to a date, and impossible dates', () => {
    expect(weekdayMismatches('Lessons on December 8 and on Monday at 10:00.', today)).toEqual([]);
    expect(weekdayMismatches('Monday, February 30', today)).toEqual([]);
  });
});
