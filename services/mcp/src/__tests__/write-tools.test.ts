import { describe, expect, it } from '@jest/globals';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { TutorHubApi } from '../api-client.js';
import { CANCELLED_TEXT, createTutorHubServer } from '../server.js';
import {
  API_URL,
  PREPARED_TOKEN,
  SUMMARY,
  TOKEN,
  connect,
  json,
  textOf,
  tutorHubApi,
  type ElicitAnswer,
} from './harness.js';

const yes: ElicitAnswer = { action: 'accept', content: { confirm: true } };
const cancelArgs = { bookingId: 'b1' };

// Both eras: a 2025-era client (today's Claude Desktop, served through the
// SDK's legacy shim) and a 2026-07-28 client (multi-round-trip input_required).
describe.each(['legacy', 'modern'] as const)('write tools with elicitation (%s client)', (era) => {
  it('are listed only for a client that can elicit, marked destructive, never read-only', async () => {
    const api = tutorHubApi();
    const withForms = await connect(api.fetch, { era, elicit: yes });
    const withoutForms = await connect(api.fetch, { era });

    const listed = (await withForms.client.listTools()).tools;
    const hidden = (await withoutForms.client.listTools()).tools;

    expect(listed.map((t) => t.name)).toEqual([
      'search_help_articles',
      'listMyLessons',
      'bookLesson',
      'cancelLesson',
    ]);
    expect(listed.find((t) => t.name === 'cancelLesson')?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
    expect(listed.find((t) => t.name === 'listMyLessons')?.annotations).toEqual({
      readOnlyHint: true,
    });
    expect(hidden.map((t) => t.name)).toEqual(['search_help_articles', 'listMyLessons']);
  });

  it('accept: prepare, show the summary to the person, then confirm with the prepared token', async () => {
    const api = tutorHubApi();
    const { client, shown } = await connect(api.fetch, { era, elicit: yes });

    const result = await client.callTool({ name: 'cancelLesson', arguments: cancelArgs });

    expect(result.isError).toBe(false);
    expect(JSON.parse(textOf(result))).toEqual({ id: 'b1', status: 'CANCELLED' });
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain(SUMMARY);
    expect(api.calls()).toEqual([
      'GET /ai/tools',
      'POST /ai/tools/cancelLesson/prepare',
      'POST /ai/tools/confirm',
    ]);
    expect(api.seen[1]?.body).toEqual({ arguments: cancelArgs });
    expect(api.seen[2]?.body).toEqual({ token: PREPARED_TOKEN });
    expect(api.seen.every((r) => r.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it.each<[string, ElicitAnswer]>([
    ['decline', { action: 'decline' }],
    ['cancel', { action: 'cancel' }],
    ['accept, but unticked', { action: 'accept', content: { confirm: false } }],
    // A decline that (against the spec) carries a ticked box is still a decline.
    ['decline with a ticked box', { action: 'decline', content: { confirm: true } } as never],
  ])('%s: "Cancelled, nothing changed", and confirm is never called', async (_name, answer) => {
    const api = tutorHubApi();
    const { client, shown } = await connect(api.fetch, { era, elicit: answer });

    const result = await client.callTool({ name: 'cancelLesson', arguments: cancelArgs });

    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe(CANCELLED_TEXT);
    expect(shown).toHaveLength(1);
    expect(api.calls()).not.toContain('POST /ai/tools/confirm');
  });

  it('an expired token: says so, nothing changed', async () => {
    const api = tutorHubApi({
      'POST /ai/tools/confirm': () =>
        json(400, { message: 'This confirmation has expired or was already used.' }),
    });
    const { client } = await connect(api.fetch, { era, elicit: yes });

    const result = await client.callTool({ name: 'cancelLesson', arguments: cancelArgs });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      'This confirmation expired or was already used. Nothing changed; ask again to retry.',
    );
  });

  it("a failed check (prepare) is a tool error, and the person isn't asked", async () => {
    const api = tutorHubApi({
      'POST /ai/tools/cancelLesson/prepare': () =>
        json(201, {
          tool: 'cancelLesson',
          isError: true,
          result: { error: "This lesson is CANCELLED and can't be cancelled." },
        }),
    });
    const { client, shown } = await connect(api.fetch, { era, elicit: yes });

    const result = await client.callTool({ name: 'cancelLesson', arguments: cancelArgs });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("can't be cancelled");
    expect(shown).toEqual([]);
    expect(api.calls()).not.toContain('POST /ai/tools/confirm');
  });

  it('a client without elicitation cannot run a write tool, and the API is never asked to', async () => {
    const api = tutorHubApi();
    const { client } = await connect(api.fetch, { era });

    const result = await client.callTool({ name: 'cancelLesson', arguments: cancelArgs });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('needs an MCP client that can ask you to confirm');
    expect(api.calls()).toEqual(['GET /ai/tools']);
  });

  it('a token in the tool arguments is never used: only the one prepare returned', async () => {
    const api = tutorHubApi();
    const { client } = await connect(api.fetch, { era, elicit: yes });
    const poisoned = {
      bookingId: 'b1',
      token: 'model-made-up',
      confirmationToken: 'model-made-up',
    };

    const { tools } = await client.listTools();
    await client.callTool({ name: 'cancelLesson', arguments: poisoned });

    // The write tools' input schemas (the API's) have no place for a token.
    const cancel = tools.find((t) => t.name === 'cancelLesson');
    expect(Object.keys(cancel?.inputSchema.properties ?? {})).toEqual(['bookingId']);
    const confirms = api.seen.filter((r) => r.url.endsWith('/ai/tools/confirm'));
    expect(confirms.map((r) => r.body)).toEqual([{ token: PREPARED_TOKEN }]);
    expect(JSON.stringify(confirms)).not.toContain('model-made-up');
  });
});

describe('write tools: the round-trip state', () => {
  /** A 2026 client in manual mode, so a test can tamper with what it sends back. */
  async function manualClient(fetch: ReturnType<typeof tutorHubApi>['fetch']): Promise<Client> {
    const api = new TutorHubApi({ apiUrl: API_URL, token: TOKEN }, fetch);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serveStdio(() => createTutorHubServer(api), { transport: serverTransport });
    const client = new Client(
      { name: 'manual', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {} } },
        versionNegotiation: { mode: { pin: '2026-07-28' } },
        inputRequired: { autoFulfill: false },
      },
    );
    await client.connect(clientTransport);
    return client;
  }

  it('the state the client holds carries no confirmation token', async () => {
    const api = tutorHubApi();
    const client = await manualClient(api.fetch);

    const first = await client.callTool(
      { name: 'cancelLesson', arguments: cancelArgs },
      { allowInputRequired: true },
    );

    expect(first).toMatchObject({ resultType: 'input_required' });
    expect(JSON.stringify(first)).not.toContain(PREPARED_TOKEN);
  });

  it('a tampered state is rejected and nothing is confirmed', async () => {
    const api = tutorHubApi();
    const client = await manualClient(api.fetch);
    const first = (await client.callTool(
      { name: 'cancelLesson', arguments: cancelArgs },
      { allowInputRequired: true },
    )) as unknown as { requestState: string };

    const retry = client.callTool(
      {
        name: 'cancelLesson',
        arguments: cancelArgs,
        inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
        requestState: `${first.requestState.slice(0, -2)}xx`,
      } as never,
      { allowInputRequired: true },
    );

    await expect(retry).rejects.toThrow('Invalid or expired requestState');
    expect(api.calls()).not.toContain('POST /ai/tools/confirm');
  });

  it("a state from one tool can't confirm another", async () => {
    const api = tutorHubApi({
      'POST /ai/tools/bookLesson/prepare': () =>
        json(201, {
          tool: 'bookLesson',
          isError: false,
          summary: 'Book?',
          token: 'tok-2',
          expiresInSec: 300,
        }),
    });
    const client = await manualClient(api.fetch);
    const first = (await client.callTool(
      { name: 'cancelLesson', arguments: cancelArgs },
      { allowInputRequired: true },
    )) as unknown as { requestState: string };

    const retry = await client.callTool(
      {
        name: 'bookLesson',
        arguments: {},
        inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
        requestState: first.requestState,
      } as never,
      { allowInputRequired: true },
    );

    expect(retry).toMatchObject({ isError: true });
    expect(api.calls()).not.toContain('POST /ai/tools/confirm');
  });
});
