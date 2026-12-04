import { describe, expect, it } from '@jest/globals';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { TutorHubApi, type FetchLike } from '../api-client.js';
import { createTutorHubServer } from '../server.js';

const TOKEN = 'test-jwt';

interface SeenRequest {
  url: string;
  method: string;
  authorization: string | undefined;
  body: unknown;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** A fake TutorHub API: answers from `respond`, and records what it was asked. */
function fakeApi(respond: (url: string, init: RequestInit) => Response): {
  fetch: FetchLike;
  seen: SeenRequest[];
} {
  const seen: SeenRequest[] = [];
  const fetch: FetchLike = (url, init) => {
    const headers = init.headers as Record<string, string>;
    seen.push({
      url,
      method: init.method ?? 'GET',
      authorization: headers['authorization'],
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return Promise.resolve(respond(url, init));
  };
  return { fetch, seen };
}

/** A real MCP client connected to our server in memory — what Claude Desktop does over stdio. */
async function connect(fetch: FetchLike): Promise<Client> {
  const api = new TutorHubApi({ apiUrl: 'http://api.test', token: TOKEN }, fetch);
  const server = createTutorHubServer(api);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}

const helpTool = {
  name: 'search_help_articles',
  description: 'Search help articles',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  kind: 'read',
};

function textOf(result: unknown): string {
  const content = (result as { content: { type: string; text: string }[] }).content;
  return content.map((part) => part.text).join('\n');
}

describe('TutorHub MCP server', () => {
  it('tools/list exposes exactly the tools the API lists, with the token sent', async () => {
    const { fetch, seen } = fakeApi(() => json(200, [helpTool]));
    const client = await connect(fetch);

    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name)).toEqual(['search_help_articles']);
    expect(tools[0]?.description).toBe('Search help articles');
    expect(tools[0]?.inputSchema).toMatchObject({ required: ['query'] });
    expect(tools[0]?.annotations?.readOnlyHint).toBe(true);
    expect(seen).toEqual([
      {
        url: 'http://api.test/ai/tools',
        method: 'GET',
        authorization: `Bearer ${TOKEN}`,
        body: undefined,
      },
    ]);
  });

  it('tools/call forwards the name and arguments, and returns the result as text', async () => {
    const lessons = { lessons: [{ id: 'b1', status: 'CONFIRMED' }] };
    const { fetch, seen } = fakeApi(() =>
      json(201, { tool: 'listMyLessons', isError: false, result: lessons }),
    );
    const client = await connect(fetch);

    const result = await client.callTool({ name: 'listMyLessons', arguments: { limit: 5 } });

    expect(result.isError).toBe(false);
    expect(JSON.parse(textOf(result))).toEqual(lessons);
    expect(seen[0]).toMatchObject({
      url: 'http://api.test/ai/tools/listMyLessons/execute',
      method: 'POST',
      body: { arguments: { limit: 5 } },
    });
  });

  it("passes a tool's own error through as isError", async () => {
    const { fetch } = fakeApi(() =>
      json(201, { tool: 'searchTutors', isError: true, result: { error: 'bad subject' } }),
    );
    const client = await connect(fetch);

    const result = await client.callTool({ name: 'searchTutors', arguments: {} });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('bad subject');
  });

  it.each([
    [401, { message: 'Invalid token.' }, {}, 'TutorHub rejected the token'],
    [
      403,
      { message: "Write tools can't run here yet" },
      {},
      "Not allowed: Write tools can't run here yet",
    ],
    [404, { message: 'Unknown tool: deleteEverything' }, {}, 'Unknown tool'],
    [429, { message: 'Too many requests.' }, { 'retry-after': '37' }, 'Try again in 37 s'],
    [500, { message: 'Internal server error' }, {}, 'TutorHub API error (500)'],
  ])(
    'turns an API %i into a clear tool error, not a crash',
    async (status, body, headers, text) => {
      const { fetch } = fakeApi(() => json(status, body, headers));
      const client = await connect(fetch);

      const result = await client.callTool({ name: 'bookLesson', arguments: {} });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(text);
    },
  );

  it("shows the API's 404 message once, without repeating it", async () => {
    const { fetch } = fakeApi(() => json(404, { message: 'Unknown tool: deleteEverything' }));
    const client = await connect(fetch);

    const result = await client.callTool({ name: 'deleteEverything', arguments: {} });

    expect(textOf(result)).toBe('Unknown tool: deleteEverything');
  });

  it('says so clearly when the API is unreachable', async () => {
    const client = await connect(() => Promise.reject(new TypeError('fetch failed')));

    const result = await client.callTool({ name: 'listMyLessons', arguments: {} });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Can't reach the TutorHub API at http://api.test.");
  });

  it('tools/list reports an API failure as an error the client sees', async () => {
    const { fetch } = fakeApi(() => json(401, { message: 'Invalid token.' }));
    const client = await connect(fetch);

    await expect(client.listTools()).rejects.toThrow('TutorHub rejected the token');
  });
});
