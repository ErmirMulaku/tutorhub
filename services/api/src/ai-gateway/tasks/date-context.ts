const DAYS_AHEAD = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

function weekdayOf(date: Date): string {
  return date.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * The date lines of the chat system prompt: today with its weekday and
 * timezone, then the next 14 days with theirs. Models are unreliable at
 * working out weekdays from a bare date (the eval caught "next Wednesday"
 * proposed as a Friday), so they look the day up here instead.
 */
export function dateContext(now: Date): string {
  const upcoming = Array.from({ length: DAYS_AHEAD }, (_, index) => {
    const day = new Date(now.getTime() + (index + 1) * DAY_MS);
    return `${weekdayOf(day)} ${isoDay(day)}`;
  });
  return [
    `Today is ${weekdayOf(now)}, ${isoDay(now)} (timezone: UTC).`,
    `The next ${String(DAYS_AHEAD)} days are: ${upcoming.join(', ')}.`,
    'Resolve relative dates ("tomorrow", "Monday", "next Wednesday") to YYYY-MM-DD using only ' +
      'this list — never work out a weekday yourself. "<Weekday>" means the first such day after ' +
      'today; "next <weekday>" means the one a week after that.',
  ].join(' ');
}
