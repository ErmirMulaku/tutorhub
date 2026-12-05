import { describe, expect, it } from '@jest/globals';
import { TOKEN, connect, json, textOf, tutorHubApi } from './harness.js';

describe('TutorHub MCP server: read tools', () => {
  it('tools/list exposes exactly the tools the API lists, with the token sent', async () => {
    const api = tutorHubApi();
    const { client } = await connect(api.fetch);

    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name)).toEqual(['search_help_articles', 'listMyLessons']);
    expect(tools[0]?.description).toBe('Search help articles');
    expect(tools[0]?.inputSchema).toMatchObject({ required: ['query'] });
    expect(tools[0]?.annotations?.readOnlyHint).toBe(true);
    expect(api.seen).toEqual([
      {
        url: 'http://api.test/ai/tools',
        method: 'GET',
        authorization: `Bearer ${TOKEN}`,
        body: undefined,
      },
    ]);
  });

  it('tools/call forwards the name and arguments, and returns the result as text', async () => {
    const api = tutorHubApi();
    const { client } = await connect(api.fetch);

    const result = await client.callTool({ name: 'listMyLessons', arguments: { include: 'all' } });

    expect(result.isError).toBe(false);
    expect(JSON.parse(textOf(result))).toEqual({ lessons: [{ id: 'b1', status: 'CONFIRMED' }] });
    const execute = api.seen.find((r) => r.url.endsWith('/execute'));
    expect(execute).toMatchObject({
      url: 'http://api.test/ai/tools/listMyLessons/execute',
      method: 'POST',
      body: { arguments: { include: 'all' } },
    });
  });

  it("passes a tool's own error through as isError", async () => {
    const api = tutorHubApi({
      'POST /ai/tools/search_help_articles/execute': () =>
        json(201, { tool: 'search_help_articles', isError: true, result: { error: 'bad query' } }),
    });
    const { client } = await connect(api.fetch);

    const result = await client.callTool({ name: 'search_help_articles', arguments: {} });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('bad query');
  });

  it.each([
    [401, { message: 'Invalid token.' }, {}, 'TutorHub rejected the token'],
    [403, { message: 'student may not use tool: x' }, {}, 'Not allowed: student may not use tool'],
    [404, { message: 'Unknown tool: deleteEverything' }, {}, 'Unknown tool'],
    [429, { message: 'Too many requests.' }, { 'retry-after': '37' }, 'Try again in 37 s'],
    [500, { message: 'Internal server error' }, {}, 'TutorHub API error (500)'],
  ])(
    'turns an API %i into a clear tool error, not a crash',
    async (status, body, headers, text) => {
      const api = tutorHubApi({
        'POST /ai/tools/listMyLessons/execute': () => json(status, body, headers),
      });
      const { client } = await connect(api.fetch);

      const result = await client.callTool({ name: 'listMyLessons', arguments: {} });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(text);
    },
  );

  it("forwards a tool the API didn't list, so the API's own 404 is shown once", async () => {
    const api = tutorHubApi({
      'POST /ai/tools/deleteEverything/execute': () =>
        json(404, { message: 'Unknown tool: deleteEverything' }),
    });
    const { client } = await connect(api.fetch);

    const result = await client.callTool({ name: 'deleteEverything', arguments: {} });

    expect(textOf(result)).toBe('Unknown tool: deleteEverything');
  });

  it('says so clearly when the API is unreachable', async () => {
    const { client } = await connect(() => Promise.reject(new TypeError('fetch failed')));

    const result = await client.callTool({ name: 'listMyLessons', arguments: {} });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Can't reach the TutorHub API at http://api.test.");
  });

  it('tools/list reports an API failure as an error the client sees', async () => {
    const api = tutorHubApi({ 'GET /ai/tools': () => json(401, { message: 'Invalid token.' }) });
    const { client } = await connect(api.fetch);

    await expect(client.listTools()).rejects.toThrow('TutorHub rejected the token');
  });
});
