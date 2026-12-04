import { describe, expect, it } from '@jest/globals';
import { bookingAgentPrompt, combinePrompt, splitPrompt } from '../agents.js';

const NOW = new Date('2026-12-04T12:00:00.000Z');

describe('bookingAgentPrompt', () => {
  const prompt = bookingAgentPrompt(NOW, 'student');

  it('proposes with the write tool when the details are clear, instead of asking in text', () => {
    expect(prompt).toContain('CALL the tool right away instead of asking "shall I?" in text');
  });

  it('asks which lesson when several match a cancellation', () => {
    expect(prompt).toContain('several lessons match a cancellation (list them and ask which one)');
  });

  it('never offers an action the user did not ask for', () => {
    expect(prompt).toContain('Never propose or offer a booking or cancellation the user did not');
  });

  it("trusts listMyLessons' upcoming flag and weekday", () => {
    expect(prompt).toContain('call them upcoming only if "upcoming" is true');
  });
});

describe('splitPrompt', () => {
  const prompt = splitPrompt('student');

  it('gives each specialist a self-contained question with the context it needs', () => {
    expect(prompt).toContain("Each specialist sees ONLY its question, never the user's message");
  });

  it('keeps the booking question to the action the user asked for', () => {
    expect(prompt).toContain('Never add an action the user did not ask for');
  });
});

describe('combinePrompt', () => {
  const prompt = combinePrompt();

  it('keeps every required fact and any pending confirmation', () => {
    expect(prompt).toContain('keep EVERY fact the user needs from them');
    expect(prompt).toContain('always say the user must confirm it');
    expect(prompt).toContain('keep that question');
  });

  it('adds no offers of its own', () => {
    expect(prompt).toContain('Never add an offer, suggestion or question');
  });
});
