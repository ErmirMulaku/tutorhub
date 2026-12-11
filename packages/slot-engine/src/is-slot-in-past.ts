import type { Slot } from './types.js';

/** Returns true when the slot has already started (slot.start <= now). */
export function isSlotInPast(slot: Slot, now: Date): boolean {
  return new Date(slot.start) <= now;
}
