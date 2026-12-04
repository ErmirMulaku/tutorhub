import { describe, expect, it } from '@jest/globals';
import { bookingAgentPrompt } from '../agents.js';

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
