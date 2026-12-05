import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { TutorHubApi, type FetchLike } from '../api-client.js';
import { createTutorHubServer, type TutorHubServerOptions } from '../server.js';

export const TOKEN = 'test-jwt';
export const API_URL = 'http://api.test';

export interface SeenRequest {
  url: string;
  method: string;
  authorization: string | undefined;
  body: unknown;
}

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** A fake TutorHub API: answers from `respond`, and records what it was asked. */
export function fakeApi(respond: (path: string, body: unknown, method: string) => Response): {
  fetch: FetchLike;
  seen: SeenRequest[];
} {
  const seen: SeenRequest[] = [];
  const fetch: FetchLike = (url, init) => {
    const headers = init.headers as Record<string, string>;
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const method = init.method ?? 'GET';
    seen.push({ url, method, authorization: headers['authorization'], body });
    return Promise.resolve(respond(url.replace(API_URL, ''), body, method));
  };
  return { fetch, seen };
}

/** What a person answers in the client's confirmation form. */
export type ElicitAnswer =
  | { action: 'accept'; content: Record<string, string | number | boolean | string[]> }
  | { action: 'decline' }
  | { action: 'cancel' };

export interface ConnectOptions {
  /** `legacy` = a 2025-era client such as today's Claude Desktop; `modern` = 2026-07-28. */
  era?: 'legacy' | 'modern';
  /**
   * Declares the elicitation capability and answers every form with this
   * (recording the messages shown). Leave out for a client that can't elicit.
   */
  elicit?: ElicitAnswer;
  server?: TutorHubServerOptions;
}

/**
 * A real MCP client (the SDK's) connected to our server in memory, through
 * the same `serveStdio` entry index.ts uses — so both protocol eras are served
 * exactly as over stdio.
 */
export async function connect(
  fetch: FetchLike,
  options: ConnectOptions = {},
): Promise<{ client: Client; shown: string[] }> {
  const api = new TutorHubApi({ apiUrl: API_URL, token: TOKEN }, fetch);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  serveStdio(() => createTutorHubServer(api, options.server), { transport: serverTransport });

  const shown: string[] = [];
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    {
      capabilities: options.elicit === undefined ? {} : { elicitation: { form: {} } },
      ...(options.era === 'modern'
        ? { versionNegotiation: { mode: { pin: '2026-07-28' as const } } }
        : {}),
    },
  );
  const answer = options.elicit;
  if (answer !== undefined) {
    client.setRequestHandler('elicitation/create', (request) => {
      shown.push(request.params.message);
      return Promise.resolve(answer);
    });
  }
  await client.connect(clientTransport);
  return { client, shown };
}

export function textOf(result: unknown): string {
  const content = (result as { content: { type: string; text: string }[] }).content;
  return content.map((part) => part.text).join('\n');
}

const schema = (properties: Record<string, unknown>, required: string[] = []): unknown => ({
  type: 'object',
  properties,
  required,
});

/** GET /ai/tools for a student: four reads and the two writes (kind: write). */
export const STUDENT_TOOLS = [
  {
    name: 'search_help_articles',
    description: 'Search help articles',
    inputSchema: schema({ query: { type: 'string' } }, ['query']),
    kind: 'read',
  },
  {
    name: 'listMyLessons',
    description: 'List my lessons',
    inputSchema: schema({ include: { type: 'string' } }),
    kind: 'read',
  },
  {
    name: 'bookLesson',
    description: 'Book a lesson',
    inputSchema: schema(
      { tutorId: { type: 'string' }, subjectId: { type: 'string' }, startTime: { type: 'string' } },
      ['tutorId', 'subjectId', 'startTime'],
    ),
    kind: 'write',
  },
  {
    name: 'cancelLesson',
    description: 'Cancel a lesson',
    inputSchema: schema({ bookingId: { type: 'string' } }, ['bookingId']),
    kind: 'write',
  },
];

/** A tutor's token: only the shared help search. */
export const TUTOR_TOOLS = STUDENT_TOOLS.slice(0, 1);

export const SUMMARY = 'Cancel Physics with Lena Hartmann on Wed 16 Dec 2099, 15:00 UTC?';
export const PREPARED_TOKEN = 'tok-from-prepare';

type Route = (body: unknown) => Response;

/**
 * The TutorHub API as the MCP server sees it, answering by "METHOD path".
 * `overrides` replace single routes; anything unrouted is a 404, so a test
 * fails loudly if the server calls something unexpected.
 */
export function tutorHubApi(overrides: Record<string, Route> = {}): {
  fetch: FetchLike;
  seen: SeenRequest[];
  calls: () => string[];
} {
  const routes: Record<string, Route> = {
    'GET /ai/tools': () => json(200, STUDENT_TOOLS),
    'GET /help/articles': () =>
      json(200, [
        { id: 'refunds', title: 'Refunds' },
        { id: 'rescheduling', title: 'Rescheduling a lesson' },
      ]),
    'GET /help/articles/refunds': () =>
      json(200, { id: 'refunds', title: 'Refunds', body: 'Card refunds take 5–10 business days.' }),
    'POST /ai/tools/search_help_articles/execute': () =>
      json(201, { tool: 'search_help_articles', isError: false, result: { chunks: [] } }),
    'POST /ai/tools/listMyLessons/execute': () =>
      json(201, {
        tool: 'listMyLessons',
        isError: false,
        result: { lessons: [{ id: 'b1', status: 'CONFIRMED' }] },
      }),
    'POST /ai/tools/cancelLesson/prepare': () =>
      json(201, {
        tool: 'cancelLesson',
        isError: false,
        summary: SUMMARY,
        token: PREPARED_TOKEN,
        expiresInSec: 300,
      }),
    'POST /ai/tools/confirm': () =>
      json(201, {
        tool: 'cancelLesson',
        isError: false,
        result: { id: 'b1', status: 'CANCELLED' },
      }),
    ...overrides,
  };
  const { fetch, seen } = fakeApi((path, body, method) => {
    const route = routes[`${method} ${path}`];
    return route === undefined
      ? json(404, { message: `No route: ${method} ${path}` })
      : route(body);
  });
  const calls = (): string[] => seen.map((r) => `${r.method} ${r.url.replace(API_URL, '')}`);
  return { fetch, seen, calls };
}
