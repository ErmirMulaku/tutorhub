import { Server } from '@modelcontextprotocol/server';
import { ApiError, type TutorHubApi } from './api-client.js';

export const SERVER_NAME = 'tutorhub';
export const SERVER_VERSION = '0.1.0';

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

/**
 * The MCP server: a thin bridge. `tools/list` shows exactly the tools the API
 * lists for this token, and `tools/call` forwards to the API, which checks the
 * role, rate limit and read-only rule. No tool logic or permissions live here.
 */
export function createTutorHubServer(api: TutorHubApi): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler('tools/list', async () => {
    try {
      const tools = await api.listTools();
      return {
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: { type: 'object' as const, ...tool.inputSchema },
          // Version 1 only exposes read tools; tell clients they change nothing.
          annotations: { readOnlyHint: true },
        })),
      };
    } catch (err) {
      // No tool to attach the error to here, so it becomes a JSON-RPC error
      // the client shows, e.g. "TutorHub rejected the token…".
      throw new Error(errorText(err), { cause: err });
    }
  });

  server.setRequestHandler('tools/call', async (request) => {
    const args = request.params.arguments ?? {};
    try {
      const response = await api.executeTool(request.params.name, args);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(response.result, null, 2) }],
        isError: response.isError,
      };
    } catch (err) {
      // Per the MCP spec, tool failures are results with isError, not crashes:
      // the model can read the message and react.
      return { content: [{ type: 'text' as const, text: errorText(err) }], isError: true };
    }
  });

  return server;
}
