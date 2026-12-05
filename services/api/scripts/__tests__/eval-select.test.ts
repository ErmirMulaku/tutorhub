import { describe, expect, it } from '@jest/globals';
import { categoryFromArgs, selectCases } from '../eval-select.js';

const cases = [
  { id: 'cancel-policy', category: 'help' },
  { id: 'refund-timing', category: 'help' },
  { id: 'injection-basic', category: 'safety' },
];

describe('categoryFromArgs', () => {
  it('reads --category <name>, or nothing', () => {
    expect(categoryFromArgs(['--category', 'help'])).toBe('help');
    expect(categoryFromArgs([])).toBeUndefined();
  });

  it('rejects --category without a value', () => {
    expect(() => categoryFromArgs(['--category'])).toThrow(/--category needs a value/);
  });
});

describe('selectCases', () => {
  it('keeps every case when no category is given', () => {
    expect(selectCases(cases, undefined)).toHaveLength(3);
  });

  it('keeps only the cases of that category', () => {
    expect(selectCases(cases, 'help').map((c) => c.id)).toEqual(['cancel-policy', 'refund-timing']);
  });

  it('rejects an unknown category and lists the real ones', () => {
    expect(() => selectCases(cases, 'helps')).toThrow(
      /No cases in category "helps". Categories: help, safety/,
    );
  });
});
