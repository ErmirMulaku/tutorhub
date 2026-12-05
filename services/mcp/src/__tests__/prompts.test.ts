import { describe, expect, it } from '@jest/globals';
import { connect, tutorHubApi } from './harness.js';

function textsOf(messages: { role: string; content: unknown }[]): string {
  return messages.map((m) => (m.content as { text: string }).text).join('\n');
}

describe('prompts', () => {
  it('lists the three prompts with their arguments', async () => {
    const { client } = await connect(tutorHubApi().fetch);

    const { prompts } = await client.listPrompts();

    expect(
      prompts.map((p) => [p.name, (p.arguments ?? []).map((a) => [a.name, a.required])]),
    ).toEqual([
      [
        'book-a-lesson',
        [
          ['subject', true],
          ['when', false],
        ],
      ],
      ['explain-policy', [['topic', true]]],
      ['my-week', []],
    ]);
    expect(prompts.every((p) => typeof p.description === 'string')).toBe(true);
  });

  it('book-a-lesson walks through search → availability → bookLesson, confirmed by the person', async () => {
    const { client } = await connect(tutorHubApi().fetch);

    const { messages } = await client.getPrompt({
      name: 'book-a-lesson',
      arguments: { subject: 'Physics', when: 'next Wednesday afternoon' },
    });

    expect(messages.every((m) => m.role === 'user')).toBe(true);
    const text = textsOf(messages);
    expect(text).toContain('Physics');
    expect(text).toContain('next Wednesday afternoon');
    for (const tool of ['searchTutors', 'getAvailability', 'bookLesson']) {
      expect(text).toContain(tool);
    }
    expect(text).toContain('confirm');
  });

  it('book-a-lesson without "when" still works', async () => {
    const { client } = await connect(tutorHubApi().fetch);
    const { messages } = await client.getPrompt({
      name: 'book-a-lesson',
      arguments: { subject: 'Maths' },
    });
    expect(textsOf(messages)).toContain('Maths');
    expect(textsOf(messages)).not.toContain('undefined');
  });

  it('explain-policy searches the help center and cites the article resource', async () => {
    const { client } = await connect(tutorHubApi().fetch);

    const { messages } = await client.getPrompt({
      name: 'explain-policy',
      arguments: { topic: 'late cancellations' },
    });

    const text = textsOf(messages);
    expect(text).toContain('late cancellations');
    expect(text).toContain('search_help_articles');
    expect(text).toContain('tutorhub://help/');
  });

  it('my-week reads my lessons and changes nothing', async () => {
    const { client } = await connect(tutorHubApi().fetch);

    const { messages } = await client.getPrompt({ name: 'my-week' });

    const text = textsOf(messages);
    expect(text).toContain('tutorhub://me/lessons');
    expect(text).toContain("Don't change anything");
  });

  it('a missing required argument is an invalid-params error', async () => {
    const { client } = await connect(tutorHubApi().fetch);
    await expect(client.getPrompt({ name: 'explain-policy', arguments: {} })).rejects.toThrow(
      'explain-policy needs the "topic" argument',
    );
  });

  it('an unknown prompt is an invalid-params error', async () => {
    const { client } = await connect(tutorHubApi().fetch);
    await expect(client.getPrompt({ name: 'delete-everything' })).rejects.toThrow(
      'Unknown prompt: delete-everything',
    );
  });

  it('prompts never call the API', async () => {
    const api = tutorHubApi();
    const { client } = await connect(api.fetch);
    await client.listPrompts();
    await client.getPrompt({ name: 'my-week' });
    expect(api.calls()).toEqual([]);
  });
});
