import { describe, expect, it } from '@jest/globals';
import { roleContext } from '../role-context.js';

describe('roleContext', () => {
  it('tells the model it is talking to a student', () => {
    expect(roleContext('student')).toBe('The user you are talking to is a student.');
  });

  it("tells the model a tutor can't book, cancel or list lessons here", () => {
    const line = roleContext('tutor');
    expect(line).toContain('The user you are talking to is a tutor.');
    expect(line).toContain('Booking, cancelling and listing lessons are for students only');
    expect(line).toContain("say you can't do that here");
    // The eval caught the model asking tutors to "clarify your role".
    expect(line).toContain("don't ask them to clarify their role");
  });

  it('gives students no tutor rule', () => {
    expect(roleContext('student')).not.toContain('students only');
  });
});
