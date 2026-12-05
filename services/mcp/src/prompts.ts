import { ProtocolError, ProtocolErrorCode, type Server } from '@modelcontextprotocol/server';

interface PromptArgument {
  name: string;
  description: string;
  required: boolean;
}

interface PromptDefinition {
  name: string;
  title: string;
  description: string;
  arguments: PromptArgument[];
  /** The user message, from the arguments (required ones are present and non-empty). */
  text(args: Record<string, string>): string;
}

/**
 * Ready-made requests a person can pick in their MCP client. Each one only
 * tells the model which TutorHub tools and resources to use; it grants
 * nothing — every tool call still goes through the API's checks, and a write
 * still needs the person's confirmation.
 */
const PROMPTS: PromptDefinition[] = [
  {
    name: 'book-a-lesson',
    title: 'Book a lesson',
    description: 'Find a tutor for a subject, pick a free slot and book it (you confirm first).',
    arguments: [
      { name: 'subject', description: 'What to learn, e.g. "Physics".', required: true },
      {
        name: 'when',
        description: 'When you would like it, e.g. "next Wednesday afternoon".',
        required: false,
      },
    ],
    text: ({ subject = '', when }) =>
      [
        `I'd like to book a ${subject} lesson${when === undefined ? '' : ` ${when}`}.`,
        `1. Use searchTutors to find tutors who teach ${subject}, and show me a short list.`,
        `2. When I pick a tutor, use getAvailability for them and show me the free slots` +
          `${when === undefined ? '' : ` that fit "${when}"`}, with times in the tutor's timezone.`,
        '3. When I pick a slot, call bookLesson. TutorHub will ask me to confirm before anything ' +
          'is booked; if I decline, nothing changes.',
        "Don't book anything I haven't picked.",
      ].join('\n'),
  },
  {
    name: 'explain-policy',
    title: 'Explain a policy',
    description: "Explain one of TutorHub's policies from the help center, with a citation.",
    arguments: [
      {
        name: 'topic',
        description: 'The policy, e.g. "late cancellations" or "refunds".',
        required: true,
      },
    ],
    text: ({ topic = '' }) =>
      [
        `Explain TutorHub's policy on ${topic}.`,
        'Use search_help_articles to find it, answer only from what the help center says, and ' +
          'cite the article you used as tutorhub://help/<articleId> (you can read the whole ' +
          'article from that resource).',
        "If the help center doesn't cover it, say so instead of guessing.",
      ].join('\n'),
  },
  {
    name: 'my-week',
    title: 'My week',
    description: 'Your lessons for the next 7 days, by day.',
    arguments: [],
    text: () =>
      [
        'Show me my lessons for the next 7 days.',
        'Read the resource tutorhub://me/lessons (or call listMyLessons), keep the lessons that ' +
          'start in the next 7 days, and list them by day with the time, subject and tutor.',
        "Don't change anything.",
      ].join('\n'),
  },
];

export function registerPrompts(server: Server): void {
  server.setRequestHandler('prompts/list', () =>
    Promise.resolve({
      prompts: PROMPTS.map(({ name, title, description, arguments: args }) => ({
        name,
        title,
        description,
        arguments: args,
      })),
    }),
  );

  server.setRequestHandler('prompts/get', (request) => {
    const prompt = PROMPTS.find((p) => p.name === request.params.name);
    if (prompt === undefined) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Unknown prompt: ${request.params.name}`,
      );
    }
    const given = request.params.arguments ?? {};
    const args: Record<string, string> = {};
    for (const arg of prompt.arguments) {
      const value = given[arg.name]?.trim() ?? '';
      if (value === '') {
        if (arg.required) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `${prompt.name} needs the "${arg.name}" argument.`,
          );
        }
        continue;
      }
      args[arg.name] = value;
    }
    return Promise.resolve({
      description: prompt.description,
      messages: [
        { role: 'user' as const, content: { type: 'text' as const, text: prompt.text(args) } },
      ],
    });
  });
}
