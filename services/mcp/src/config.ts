/** Where the TutorHub API is, and whose token to call it with. */
export interface McpConfig {
  apiUrl: string;
  token: string;
}

/**
 * Reads the two settings from the environment. Fails with a clear message if
 * one is missing; the token itself is never printed or logged.
 */
export function readConfig(env: Record<string, string | undefined>): McpConfig {
  const apiUrl = env['TUTORHUB_API_URL']?.trim() ?? '';
  const token = env['TUTORHUB_TOKEN']?.trim() ?? '';
  const missing = [
    apiUrl === '' ? 'TUTORHUB_API_URL' : undefined,
    token === '' ? 'TUTORHUB_TOKEN' : undefined,
  ].filter((name) => name !== undefined);
  if (missing.length > 0) {
    throw new Error(
      `Missing ${missing.join(' and ')}. Set TUTORHUB_API_URL (e.g. http://localhost:4000) and ` +
        'TUTORHUB_TOKEN (a JWT from POST /auth/dev-login). See docs/mcp.md.',
    );
  }
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new Error(`TUTORHUB_API_URL is not a valid URL: ${apiUrl}`);
  }
  // No trailing slash, so paths can be appended as `${apiUrl}/ai/tools`.
  return { apiUrl: url.toString().replace(/\/+$/, ''), token };
}
