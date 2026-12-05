import { Client } from '@modelcontextprotocol/client';

/** Where the demo prints and how it asks the person a question (the terminal, or a test). */
export interface DemoIo {
  print(line: string): void;
  ask(question: string): Promise<string>;
}

export interface DemoOptions {
  /** Also try cancelLesson on this booking; the person is asked y/n first. */
  cancelBookingId?: string;
}

const HELP_ARTICLE = 'tutorhub://help/refunds';
const HELP_QUESTION = 'How long does a card refund take?';

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.map((part) => part.text ?? `[${part.type}]`).join('\n');
}

function clip(text: string, max = 400): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/**
 * Our own MCP client. It declares form elicitation, so the server offers it
 * the write tools, and answers every confirmation form by asking the person
 * — never by itself. It negotiates the newest protocol the server supports.
 */
export function createDemoClient(io: DemoIo): Client {
  const client = new Client(
    { name: 'tutorhub-mcp-demo', version: '0.1.0' },
    {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: 'auto' },
    },
  );
  client.setRequestHandler('elicitation/create', async (request) => {
    io.print('');
    io.print('TutorHub asks you to confirm:');
    io.print(`  ${request.params.message.replace(/\n/g, '\n  ')}`);
    const answer = (await io.ask('Confirm? [y/N] ')).trim().toLowerCase();
    return answer === 'y' || answer === 'yes'
      ? { action: 'accept', content: { confirm: true } }
      : { action: 'decline' };
  });
  return client;
}

/** The tour: what the server offers, one resource, one read tool, and optionally one write. */
export async function runDemo(
  client: Client,
  io: DemoIo,
  options: DemoOptions = {},
): Promise<void> {
  const server = client.getServerVersion();
  io.print(
    `Connected to ${server?.name ?? '?'} ${server?.version ?? ''}, ` +
      `protocol ${client.getNegotiatedProtocolVersion() ?? '?'}`,
  );

  const { tools } = await client.listTools();
  io.print('');
  io.print(`Tools (${String(tools.length)}):`);
  for (const tool of tools) {
    const kind = tool.annotations?.readOnlyHint === true ? 'read' : 'write (asks you first)';
    io.print(`  ${tool.name.padEnd(22)} ${kind}`);
  }

  const { resources } = await client.listResources();
  const { resourceTemplates } = await client.listResourceTemplates();
  io.print('');
  io.print(`Resources (${String(resources.length)}):`);
  for (const resource of resources) {
    io.print(`  ${resource.uri}  ${resource.title ?? ''}`);
  }
  for (const template of resourceTemplates) {
    io.print(`  ${template.uriTemplate}  (template)`);
  }

  const { prompts } = await client.listPrompts();
  io.print('');
  io.print(`Prompts (${String(prompts.length)}):`);
  for (const prompt of prompts) {
    const args = (prompt.arguments ?? []).map((a) => `${a.name}${a.required === true ? '' : '?'}`);
    io.print(`  ${prompt.name} (${args.join(', ')})`);
  }

  io.print('');
  io.print(`Reading ${HELP_ARTICLE}:`);
  const { contents } = await client.readResource({ uri: HELP_ARTICLE });
  const article = contents[0];
  io.print(clip(article !== undefined && 'text' in article ? article.text : '(no text)'));

  io.print('');
  io.print(`search_help_articles "${HELP_QUESTION}":`);
  const search = await client.callTool({
    name: 'search_help_articles',
    arguments: { query: HELP_QUESTION },
  });
  io.print(`search_help_articles → ${search.isError === true ? 'error' : 'ok'}`);
  io.print(clip(textOf(search)));

  if (options.cancelBookingId === undefined) {
    io.print('');
    io.print(
      'No write tried. Run with --cancel <bookingId> to try cancelLesson (you confirm first).',
    );
    return;
  }
  if (!tools.some((t) => t.name === 'cancelLesson')) {
    io.print('');
    io.print('cancelLesson is not offered to this token (tutors have no student write tools).');
    return;
  }
  io.print('');
  io.print(`cancelLesson ${options.cancelBookingId}:`);
  const cancel = await client.callTool({
    name: 'cancelLesson',
    arguments: { bookingId: options.cancelBookingId },
  });
  io.print(`cancelLesson → ${cancel.isError === true ? 'error' : 'done'}`);
  io.print(textOf(cancel));
}
