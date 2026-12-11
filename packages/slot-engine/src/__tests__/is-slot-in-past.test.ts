import { isSlotInPast } from '../is-slot-in-past.js';
import type { Slot } from '../types.js';

describe('isSlotInPast', () => {
  const now = new Date('2025-06-15T10:00:00.000Z');

  it('returns true for a slot that started in the past', () => {
    const slot: Slot = {
      start: '2025-06-15T09:00:00.000Z',
      end: '2025-06-15T09:30:00.000Z',
    };
    expect(isSlotInPast(slot, now)).toBe(true);
  });

  it('returns false for a slot that starts in the future', () => {
    const slot: Slot = {
      start: '2025-06-15T11:00:00.000Z',
      end: '2025-06-15T11:30:00.000Z',
    };
    expect(isSlotInPast(slot, now)).toBe(false);
  });

  it('returns true for a slot that starts exactly at now (boundary)', () => {
    const slot: Slot = {
      start: '2025-06-15T10:00:00.000Z',
      end: '2025-06-15T10:30:00.000Z',
    };
    expect(isSlotInPast(slot, now)).toBe(true);
  });
});
