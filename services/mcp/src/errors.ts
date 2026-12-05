import { ApiError } from './api-client.js';

/** Turns an API failure into a message an MCP client (and its model) can act on. */
export function errorText(err: unknown): string {
  if (!(err instanceof ApiError)) {
    return `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
  }
  switch (err.status) {
    case 0:
      return err.message;
    case 401:
      return (
        'TutorHub rejected the token (missing, invalid or expired). Get a new one with ' +
        'POST /auth/dev-login and restart this MCP server.'
      );
    case 403:
      return `Not allowed: ${err.message}`;
    case 404:
      // The API's message already names the tool ("Unknown tool: X").
      return err.message;
    case 429:
      return err.retryAfterSec === undefined
        ? 'Rate limit reached. Try again in a minute.'
        : `Rate limit reached. Try again in ${String(err.retryAfterSec)} s.`;
    default:
      return `TutorHub API error (${String(err.status)}): ${err.message}`;
  }
}
