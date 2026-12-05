import { describe, expect, it } from '@jest/globals';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { TutorHubApi } from '../api-client.js';
import { createDemoClient, runDemo, type DemoIo } from '../client/demo-flow.js';
import { createTutorHubServer } from '../server.js';
import { API_URL, SUMMARY, TOKEN, tutorHubApi } from './harness.js';

/** Terminal stand-in: records what is printed, answers questions from a script. */
function scriptedIo(answers: string[] = []): DemoIo & { out: string; asked: string[] } {
  const io = {
    out: '',
    asked: [] as string[],
    print: (line: string) => {
      io.out += `${line}\n`;
    },
    ask: (question: string) => {
      io.asked.push(question);
      return Promise.resolve(answers.shift() ?? '');
    },
  };
  return io;
}

/** End to end in memory: our SDK client ↔ our server (serveStdio) ↔ a fake TutorHub API. */
async function demo(
  answers: string[],
  cancelBookingId?: string,
): Promise<{ io: ReturnType<typeof scriptedIo>; calls: string[] }> {
  const api = tutorHubApi();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  serveStdio(
    () => createTutorHubServer(new TutorHubApi({ apiUrl: API_URL, token: TOKEN }, api.fetch)),
    { transport: serverTransport },
  );
  const io = scriptedIo(answers);
  const client = createDemoClient(io);
  await client.connect(clientTransport);
  await runDemo(client, io, cancelBookingId === undefined ? {} : { cancelBookingId });
  await client.close();
  return { io, calls: api.calls() };
}

describe('mcp:demo, end to end in memory', () => {
  it('lists tools, resources and prompts, reads a help article and runs a read tool', async () => {
    const { io, calls } = await demo([]);

    expect(io.out).toContain('protocol 2026-07-28');
    expect(io.out).toMatch(/search_help_articles\s+read/);
    expect(io.out).toMatch(/cancelLesson\s+write \(asks you first\)/);
    expect(io.out).toContain('tutorhub://help/refunds');
    expect(io.out).toContain('tutorhub://help/{articleId}');
    expect(io.out).toContain('book-a-lesson (subject, when?)');
    expect(io.out).toContain('Card refunds take 5–10 business days.');
    expect(io.out).toContain('search_help_articles → ok');
    // Without --cancel nothing is written and no one is asked anything.
    expect(io.asked).toEqual([]);
    expect(calls).not.toContain('POST /ai/tools/cancelLesson/prepare');
  });

  it('--cancel: shows the summary, and "y" confirms it', async () => {
    const { io, calls } = await demo(['y'], 'b1');

    expect(io.out).toContain(SUMMARY);
    expect(io.asked).toEqual(['Confirm? [y/N] ']);
    expect(calls).toContain('POST /ai/tools/confirm');
    expect(io.out).toContain('"status": "CANCELLED"');
  });

  it('--cancel: anything but "y" declines, and nothing changes', async () => {
    const { io, calls } = await demo(['n'], 'b1');

    expect(io.out).toContain('Cancelled, nothing changed.');
    expect(calls).not.toContain('POST /ai/tools/confirm');
  });
});
