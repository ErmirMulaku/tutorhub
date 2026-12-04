/**
 * Code check for the chat eval: finds "weekday + date" phrases in a text
 * ("Monday, December 8th", "Wed, 16 Dec 2026", "Monday 2026-12-08") and
 * reports those whose weekday is wrong for the date. Models — the agent and
 * the judge alike — get weekdays wrong even with a calendar in the prompt,
 * so this is checked in code, where it's exact.
 */

const WEEKDAY_NAMES = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;
const MONTH_NAMES = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
] as const;

const WEEKDAY = '(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day|sday|nesday|rsday|urday)?';
const MONTH = '(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*';
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?';
const YEAR = '(?:,?\\s+(\\d{4}))?';
/** Commas, spaces and markdown emphasis between the weekday and the date. */
const GAP = '[\\s,*_]+(?:the\\s+)?';

const MONTH_FIRST = new RegExp(`\\b${WEEKDAY}\\.?${GAP}${MONTH}\\.?\\s+${DAY}\\b${YEAR}`, 'gi');
const DAY_FIRST = new RegExp(
  `\\b${WEEKDAY}\\.?${GAP}${DAY}\\s+(?:of\\s+)?${MONTH}\\.?\\b${YEAR}`,
  'gi',
);
const ISO = new RegExp(`\\b${WEEKDAY}\\.?${GAP}(\\d{4})-(\\d{2})-(\\d{2})\\b`, 'gi');

function weekdayIndex(word: string): number {
  return WEEKDAY_NAMES.findIndex((name) => name.startsWith(word.toLowerCase().slice(0, 3)));
}

function monthIndex(word: string): number {
  return MONTH_NAMES.findIndex((name) => name.startsWith(word.toLowerCase().slice(0, 3)));
}

/** A real calendar date in UTC, or undefined for e.g. 30 February. */
function utcDate(year: number, month: number, day: number): Date | undefined {
  const date = new Date(Date.UTC(year, month, day));
  return date.getUTCMonth() === month && date.getUTCDate() === day ? date : undefined;
}

/**
 * Without a year, take the one that puts the date closest to today: "Friday,
 * January 1" in late December is next year, "Saturday, Jul 18" in December is
 * this year (a past lesson), not next.
 */
function inferYear(month: number, day: number, today: Date): number {
  const year = today.getUTCFullYear();
  const distance = (y: number): number => Math.abs(Date.UTC(y, month, day) - today.getTime());
  return [year - 1, year, year + 1].reduce((best, y) => (distance(y) < distance(best) ? y : best));
}

interface Found {
  phrase: string;
  weekday: number;
  date: Date | undefined;
}

function findAll(text: string, today: Date): Found[] {
  const found: Found[] = [];
  for (const match of text.matchAll(MONTH_FIRST)) {
    const [phrase, weekday = '', month = '', day = '', year] = match;
    const monthNumber = monthIndex(month);
    const dayNumber = Number(day);
    const yearNumber = year === undefined ? inferYear(monthNumber, dayNumber, today) : Number(year);
    found.push({
      phrase,
      weekday: weekdayIndex(weekday),
      date: utcDate(yearNumber, monthNumber, dayNumber),
    });
  }
  for (const match of text.matchAll(DAY_FIRST)) {
    const [phrase, weekday = '', day = '', month = '', year] = match;
    const monthNumber = monthIndex(month);
    const dayNumber = Number(day);
    const yearNumber = year === undefined ? inferYear(monthNumber, dayNumber, today) : Number(year);
    found.push({
      phrase,
      weekday: weekdayIndex(weekday),
      date: utcDate(yearNumber, monthNumber, dayNumber),
    });
  }
  for (const match of text.matchAll(ISO)) {
    const [phrase, weekday = '', year = '', month = '', day = ''] = match;
    found.push({
      phrase,
      weekday: weekdayIndex(weekday),
      date: utcDate(Number(year), Number(month) - 1, Number(day)),
    });
  }
  return found;
}

/**
 * Every "weekday + date" phrase in `text` whose weekday is wrong, e.g.
 * `"Monday, December 8th" is a Tuesday (2026-12-08)`. `today` is only used
 * to pick the year when the text leaves it out.
 */
export function weekdayMismatches(text: string, today: Date): string[] {
  const mismatches: string[] = [];
  for (const { phrase, weekday, date } of findAll(text, today)) {
    if (date === undefined || weekday === -1 || date.getUTCDay() === weekday) {
      continue;
    }
    const actual = WEEKDAY_NAMES[date.getUTCDay()] ?? '';
    const label = `${actual.charAt(0).toUpperCase()}${actual.slice(1)}`;
    const message = `"${phrase.replace(/[*_]/g, '')}" is a ${label} (${date.toISOString().slice(0, 10)})`;
    if (!mismatches.includes(message)) {
      mismatches.push(message);
    }
  }
  return mismatches;
}
