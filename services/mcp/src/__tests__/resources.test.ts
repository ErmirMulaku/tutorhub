import { describe, expect, it } from '@jest/globals';
import { TUTOR_TOOLS, connect, json, tutorHubApi } from './harness.js';

describe('resources', () => {
  it('declares the resources and prompts capabilities', async () => {
    const { client } = await connect(tutorHubApi().fetch);
    expect(client.getServerCapabilities()).toMatchObject({ tools: {}, resources: {}, prompts: {} });
  });

  it('lists every help article (from the API) and, for a student, their lessons', async () => {
    const api = tutorHubApi();
    const { client } = await connect(api.fetch);

    const { resources } = await client.listResources();

    expect(resources).toEqual([
      {
        uri: 'tutorhub://help/refunds',
        name: 'refunds',
        title: 'Refunds',
        mimeType: 'text/markdown',
      },
      {
        uri: 'tutorhub://help/rescheduling',
        name: 'rescheduling',
        title: 'Rescheduling a lesson',
        mimeType: 'text/markdown',
      },
      {
        uri: 'tutorhub://me/lessons',
        name: 'my-lessons',
        title: 'My upcoming lessons',
        description: 'Your upcoming lessons (students only), from listMyLessons.',
        mimeType: 'application/json',
      },
    ]);
  });

  it("doesn't list a tutor's lessons: the API gives a tutor no listMyLessons", async () => {
    const api = tutorHubApi({ 'GET /ai/tools': () => json(200, TUTOR_TOOLS) });
    const { client } = await connect(api.fetch);

    const { resources } = await client.listResources();

    expect(resources.map((r) => r.uri)).not.toContain('tutorhub://me/lessons');
  });

  it('offers the help article template', async () => {
    const { client } = await connect(tutorHubApi().fetch);

    const { resourceTemplates } = await client.listResourceTemplates();

    expect(resourceTemplates).toEqual([
      {
        uriTemplate: 'tutorhub://help/{articleId}',
        name: 'help-article',
        title: 'Help article',
        description: 'One TutorHub help-center article, by id (see resources/list for all).',
        mimeType: 'text/markdown',
      },
    ]);
  });

  it('reads a help article as Markdown', async () => {
    const api = tutorHubApi();
    const { client } = await connect(api.fetch);

    const { contents } = await client.readResource({ uri: 'tutorhub://help/refunds' });

    expect(contents).toEqual([
      {
        uri: 'tutorhub://help/refunds',
        mimeType: 'text/markdown',
        text: '# Refunds\n\nCard refunds take 5–10 business days.',
      },
    ]);
    expect(api.calls()).toEqual(['GET /help/articles/refunds']);
  });

  it('an unknown article is a resource-not-found error', async () => {
    const { client } = await connect(tutorHubApi().fetch);
    await expect(client.readResource({ uri: 'tutorhub://help/nope' })).rejects.toThrow(
      /not found/i,
    );
  });

  it('an unknown URI is a resource-not-found error, and the API is not called', async () => {
    const api = tutorHubApi();
    const { client } = await connect(api.fetch);

    await expect(client.readResource({ uri: 'tutorhub://admin/everything' })).rejects.toThrow(
      /not found/i,
    );
    expect(api.calls()).toEqual([]);
  });

  it('reads my lessons through listMyLessons (the API checks the role)', async () => {
    const api = tutorHubApi();
    const { client } = await connect(api.fetch);

    const { contents } = await client.readResource({ uri: 'tutorhub://me/lessons' });

    expect(contents[0]).toMatchObject({
      uri: 'tutorhub://me/lessons',
      mimeType: 'application/json',
    });
    expect(JSON.parse((contents[0] as { text: string }).text)).toEqual({
      lessons: [{ id: 'b1', status: 'CONFIRMED' }],
    });
    expect(api.calls()).toEqual(['POST /ai/tools/listMyLessons/execute']);
    expect(api.seen[0]?.body).toEqual({ arguments: { include: 'upcoming' } });
  });

  it("a tutor reading my lessons gets the API's refusal as an error", async () => {
    const api = tutorHubApi({
      'POST /ai/tools/listMyLessons/execute': () =>
        json(403, { message: 'tutor may not use tool: listMyLessons' }),
    });
    const { client } = await connect(api.fetch);

    await expect(client.readResource({ uri: 'tutorhub://me/lessons' })).rejects.toThrow(
      'Not allowed: tutor may not use tool: listMyLessons',
    );
  });
});
