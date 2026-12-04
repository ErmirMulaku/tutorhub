import type { PrincipalKind } from '../../auth/auth-user.js';

/**
 * The role line of the chat system prompt: who the model is talking to.
 * Only the role — never an id or a name. Without it the model didn't know a
 * tutor can't book, cancel or list lessons, and asked them to "clarify your
 * role" instead of saying it can't (caught by the chat eval).
 */
export function roleContext(kind: PrincipalKind): string {
  if (kind === 'tutor') {
    return (
      'The user you are talking to is a tutor. Booking, cancelling and listing lessons are for ' +
      "students only, so if a tutor asks for one of these, say you can't do that here — don't ask " +
      'them to clarify their role.'
    );
  }
  return 'The user you are talking to is a student.';
}
