import { describe, expect, it } from '@jest/globals';
import { dateContext } from '../date-context.js';

/** The upcoming "Weekday YYYY-MM-DD" entries, in order. */
function upcomingDays(text: string): string[] {
  const list = /The next 14 days are: (.*?)\./.exec(text)?.[1] ?? '';
  return list.split(', ');
}

describe('dateContext', () => {
  // Friday 4 December 2026, early morning UTC — the eval run that caught the bug.
  const friday = new Date('2026-12-04T03:41:00Z');

  it('states today with its weekday and timezone', () => {
    expect(dateContext(friday)).toContain('Today is Friday, 2026-12-04 (timezone: UTC).');
  });

  it('lists the next 14 days, each with its correct weekday', () => {
    const days = upcomingDays(dateContext(friday));
    expect(days).toHaveLength(14);
    expect(days[0]).toBe('Saturday 2026-12-05');
    // The agent once proposed Friday the 11th for a Wednesday request.
    expect(days).toContain('Wednesday 2026-12-09');
    expect(days).toContain('Friday 2026-12-11');
    expect(days[13]).toBe('Friday 2026-12-18');
  });

  it('crosses a month and year boundary correctly', () => {
    const days = upcomingDays(dateContext(new Date('2026-12-28T12:00:00Z')));
    expect(days[0]).toBe('Tuesday 2026-12-29');
    expect(days).toContain('Friday 2027-01-01');
    expect(days[13]).toBe('Monday 2027-01-11');
  });

  it('uses the UTC date, even just before midnight UTC', () => {
    expect(dateContext(new Date('2026-12-04T23:59:59Z'))).toContain('Today is Friday, 2026-12-04');
  });

  it('tells the model to look weekdays up instead of calculating them', () => {
    expect(dateContext(friday)).toContain('never work out a weekday yourself');
  });

  it('defines "next <weekday>" as the week after the first such day', () => {
    // On Friday 4 Dec: "Wednesday" is the 9th, "next Wednesday" the 16th — how users say it.
    expect(dateContext(friday)).toContain(
      '"<Weekday>" means the first such day after today; "next <weekday>" means the one a week ' +
        'after that.',
    );
  });
});
