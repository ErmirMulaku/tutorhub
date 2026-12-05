#!/usr/bin/env node
/**
 * `npm run mcp:demo` — our own MCP client, end to end over real stdio.
 *
 *   TUTORHUB_API_URL=http://localhost:4000 TUTORHUB_TOKEN=<jwt> npm run mcp:demo
 *   … npm run mcp:demo -- --cancel <bookingId>    # also try a write (you answer y/n)
 *
 * It starts the built server (dist/index.js) as a child process, the way
 * Claude Desktop does, and passes it the two variables. Confirmation forms are
 * answered by you in this terminal. See docs/mcp.md.
 */
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { readConfig } from '../config.js';
import { createDemoClient, runDemo, type DemoIo } from './demo-flow.js';

function cancelBookingId(argv: string[]): string | undefined {
  const at = argv.indexOf('--cancel');
  if (at === -1) return undefined;
  const id = argv[at + 1];
  if (id === undefined || id.startsWith('--')) {
    throw new Error('--cancel needs a booking id (from listMyLessons).');
  }
  return id;
}

/**
 * Answers from the terminal, one line per question. Lines are queued as they
 * arrive, so piped answers (`echo y | npm run mcp:demo …`) work too; once
 * input has ended, every question is answered "" — which declines.
 */
function terminalIo(): DemoIo & { close(): void } {
  const lines: string[] = [];
  const waiting: ((line: string) => void)[] = [];
  let ended = false;
  const input = createInterface({ input: process.stdin });
  input.on('line', (line) => {
    const next = waiting.shift();
    if (next === undefined) lines.push(line);
    else next(line);
  });
  input.on('close', () => {
    ended = true;
    for (const next of waiting.splice(0)) next('');
  });
  return {
    print: (line) => {
      console.log(line);
    },
    ask: (question) => {
      process.stdout.write(question);
      const line = lines.shift();
      if (line !== undefined || ended) return Promise.resolve(line ?? '');
      return new Promise((resolve) => waiting.push(resolve));
    },
    close: () => {
      input.close();
    },
  };
}

async function main(): Promise<void> {
  const config = readConfig(process.env);
  const bookingId = cancelBookingId(process.argv.slice(2));
  const io = terminalIo();

  const client = createDemoClient(io);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../index.js', import.meta.url))],
      env: { TUTORHUB_API_URL: config.apiUrl, TUTORHUB_TOKEN: config.token },
      stderr: 'inherit',
    }),
  );
  try {
    await runDemo(client, io, bookingId === undefined ? {} : { cancelBookingId: bookingId });
  } finally {
    io.close();
    await client.close();
  }
}

main().catch((err: unknown) => {
  console.error(`mcp:demo failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
