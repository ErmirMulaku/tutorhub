import { describe, expect, it } from '@jest/globals';
import type { ConfigService } from '@nestjs/config';
import type { Principal } from '../../../auth/principal.js';
import { ConfirmationService } from '../../../confirmation/confirmation.service.js';
import type { RedisService } from '../../../limits/redis.service.js';
import type { StreamToken } from '../../../llm/llm-client.js';
import type {
  ModelRouterService,
  RouterRequest,
  RouterResult,
  RouterStreamResult,
} from '../../../llm/model-router.service.js';
import { ToolRegistryService, type ToolDefinition } from '../../../tools/tool-registry.js';
import type { UsageLogEntry, UsageLogService } from '../../../usage/usage-log.service.js';
import { ChatTask } from '../../chat.task.js';
import type { PlanAndActTask } from '../../plan-and-act/plan-and-act.task.js';
import type { TaskResult } from '../../task-registry.js';
import { TUTOR_BOOKING_REFUSAL, parseRoute, parseSplit } from '../agents.js';
import { MultiAgentTask } from '../multi-agent.task.js';

const student: Principal = { id: 'student-1', kind: 'student' };
const tutor: Principal = { id: 'tutor-1', kind: 'tutor' };

type StreamTurn = {
  text?: string;
  toolUses?: { id: string; name: string; input: Record<string, unknown> }[];
};

/**
 * Scripted model: `replies` answers the plain calls in order (router, split,
 * combine, out-of-scope), `turns` answers the agent loop's streaming turns.
 * Every call costs 10 + 10 tokens.
 */
class ScriptedRouter {
  replies: (string | Error)[] = [];
  turns: StreamTurn[] = [];
  runCalls: RouterRequest[] = [];
  streamCalls: RouterRequest[] = [];

  run(_modelChain: string[], request: RouterRequest): Promise<RouterResult> {
    this.runCalls.push(request);
    const reply = this.replies.shift();
    if (reply === undefined) throw new Error('ScriptedRouter: no reply left');
    if (reply instanceof Error) return Promise.reject(reply);
    return Promise.resolve({
      text: reply,
      modelId: 'stub',
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0.001,
    });
  }

  async *runStream(
    _modelChain: string[],
    request: RouterRequest,
  ): AsyncGenerator<StreamToken, RouterStreamResult> {
    await Promise.resolve();
    this.streamCalls.push(request);
    const turn = this.turns.shift();
    if (turn === undefined) throw new Error('ScriptedRouter: no turn left');
    if (turn.text !== undefined) yield { kind: 'text', text: turn.text };
    for (const toolUse of turn.toolUses ?? []) yield { kind: 'tool_use', ...toolUse };
    return {
      modelId: 'stub',
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0.001,
      stopReason: (turn.toolUses?.length ?? 0) > 0 ? 'tool_use' : 'end_turn',
    };
  }
}

function fakeRedis(): RedisService {
  const store = new Map<string, string>();
  return {
    setex: (key: string, _ttl: number, value: string) => {
      store.set(key, value);
      return Promise.resolve('OK' as const);
    },
    get: (key: string) => Promise.resolve(store.get(key) ?? null),
    del: (key: string) => Promise.resolve(store.delete(key) ? 1 : 0),
  } as unknown as RedisService;
}

interface Harness {
  task: MultiAgentTask;
  router: ScriptedRouter;
  rows: UsageLogEntry[];
  executed: string[];
  delegated: number;
}

function harness(budget?: number): Harness {
  const router = new ScriptedRouter();
  const rows: UsageLogEntry[] = [];
  const executed: string[] = [];
  const h = { router, rows, executed, delegated: 0 } as Harness;
  const config = {
    get: (key: string, fallback?: string) => {
      if (key === 'MULTI_AGENT_TOKEN_BUDGET')
        return budget === undefined ? fallback : String(budget);
      if (key === 'MULTI_AGENT_ROUTER_MODEL_ID') return fallback;
      return 'stub-model';
    },
  } as unknown as ConfigService;
  const tool = (name: string, kind: 'read' | 'write'): ToolDefinition => ({
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
    kind,
    allowedKinds: name === 'search_help_articles' ? ['student', 'tutor'] : ['student'],
    requiresConfirmation: kind === 'write',
    execute: () => {
      executed.push(name);
      return Promise.resolve(
        name === 'listMyLessons' ? { lessons: [{ id: 'b2' }] } : { result: 'none' },
      );
    },
    summarize: kind === 'write' ? () => 'Cancel booking b2?' : undefined,
  });
  const registry = new ToolRegistryService([
    tool('search_help_articles', 'read'),
    tool('listMyLessons', 'read'),
    tool('cancelLesson', 'write'),
  ]);
  const routerService = router as unknown as ModelRouterService;
  const chat = new ChatTask(config, routerService, registry, new ConfirmationService(fakeRedis()));
  const planAndAct = {
    run: (): Promise<TaskResult> => {
      h.delegated += 1;
      return Promise.resolve({
        answer: 'Planned answer.',
        model: 'stub',
        usage: { inputTokens: 100, outputTokens: 100, costUsd: 0.01 },
      });
    },
  } as unknown as PlanAndActTask;
  const usageLog = { record: (e: UsageLogEntry) => rows.push(e) } as unknown as UsageLogService;
  h.task = new MultiAgentTask(config, routerService, registry, chat, planAndAct, usageLog);
  return h;
}

const route = (r: string): string => JSON.stringify({ route: r, reason: 'test' });
const split = (help: string | null, booking: string | null, steps = 1): string =>
  JSON.stringify({ helpQuestion: help, bookingQuestion: booking, dependentSteps: steps });

function ask(h: Harness, principal: Principal, content = 'hello'): Promise<TaskResult> {
  return h.task.run({
    input: { messages: [{ role: 'user', content }] },
    principal,
    requestId: 'req-1',
  });
}

const toolNames = (request: RouterRequest | undefined): string[] =>
  (request?.tools ?? []).map((t) => t.name);

describe('router and supervisor replies', () => {
  it('parses a route, and rejects anything else', () => {
    expect(parseRoute(route('booking'))).toEqual({ route: 'booking', reason: 'test' });
    expect(parseRoute('{"route": "admin"}')).toBeUndefined();
    expect(parseRoute('Route: help')).toBeUndefined();
  });

  it('parses a split, allowing null for a specialist with nothing to do', () => {
    expect(parseSplit(split('refunds?', null, 2))).toEqual({
      helpQuestion: 'refunds?',
      bookingQuestion: null,
      dependentSteps: 2,
    });
    expect(parseSplit('{"helpQuestion": 5}')).toBeUndefined();
  });
});

describe('MultiAgentTask', () => {
  it('falls back to "mixed" when the router reply is not valid JSON, and logs it', async () => {
    const h = harness();
    h.router.replies = ['I think this is about help', split('What is the refund rule?', null)];
    h.router.turns = [{ text: 'Refunds are full until 24 hours before [1].' }];

    const result = await ask(h, student, 'refund?');

    expect(result.multiAgent).toMatchObject({
      route: 'mixed',
      routerFallback: true,
      agentsRun: ['supervisor', 'help'],
    });
    expect(result.answer).toBe('Refunds are full until 24 hours before [1].');
    expect(h.rows.find((r) => r.task === 'multi_agent.router')?.status).toBe('error');
  });

  it('falls back to "mixed" when the router call fails', async () => {
    const h = harness();
    h.router.replies = [new Error('Bedrock down'), split(null, 'List my lessons')];
    h.router.turns = [{ text: 'You have one lesson.' }];

    const result = await ask(h, student);

    expect(result.multiAgent).toMatchObject({ route: 'mixed', routerFallback: true });
  });

  it('the help agent only ever gets search_help_articles, and a booking call is refused', async () => {
    const h = harness();
    h.router.replies = [route('help')];
    h.router.turns = [
      { toolUses: [{ id: 'c1', name: 'cancelLesson', input: { bookingId: 'b2' } }] },
      { text: 'I can only answer help questions.' },
    ];

    const result = await ask(h, student, 'refund rules');

    expect(toolNames(h.router.streamCalls[0])).toEqual(['search_help_articles']);
    expect(h.router.streamCalls[0]?.system).toContain('help-center agent');
    expect(result.confirmation).toBeUndefined();
    expect(h.executed).toEqual([]);
    expect(result.multiAgent?.agentsRun).toEqual(['help']);
  });

  it('a tutor routed to booking gets a polite refusal, with no tool and no model call', async () => {
    const h = harness();
    h.router.replies = [route('booking')];

    const result = await ask(h, tutor, 'Book a lesson for my student');

    expect(result.answer).toBe(TUTOR_BOOKING_REFUSAL);
    expect(h.router.streamCalls).toHaveLength(0);
    expect(result.multiAgent?.agentsRun).toEqual(['booking']);
  });

  it('a write stays a proposal: a confirmation token, never executed', async () => {
    const h = harness();
    h.router.replies = [route('booking')];
    h.router.turns = [
      { toolUses: [{ id: 'c1', name: 'listMyLessons', input: {} }] },
      { toolUses: [{ id: 'c2', name: 'cancelLesson', input: { bookingId: 'b2' } }] },
      { text: 'Please confirm below to cancel it.' },
    ];

    const result = await ask(h, student, 'Cancel my next lesson');

    // The booking agent never gets the help tool.
    expect(toolNames(h.router.streamCalls[0])).toEqual(['listMyLessons', 'cancelLesson']);
    expect(h.executed).toEqual(['listMyLessons']);
    expect(result.confirmation).toMatchObject({ toolName: 'cancelLesson' });
  });

  it('mixed: the supervisor runs both specialists on focused questions and combines them', async () => {
    const h = harness();
    h.router.replies = [
      route('mixed'),
      split('What is the refund rule for cancelling?', 'Propose cancelling my next lesson'),
      'Your next lesson is pending cancellation — please confirm. You get a full refund [1].',
    ];
    h.router.turns = [
      { text: 'Full refund more than 24 hours before [1].' },
      { toolUses: [{ id: 'c1', name: 'cancelLesson', input: { bookingId: 'b2' } }] },
      { text: 'Cancellation pending your confirmation.' },
    ];

    const result = await ask(h, student, 'Cancel my next lesson and tell me the refund');

    // Each specialist saw only its own question and its own tools.
    expect(h.router.streamCalls[0]?.messages[0]?.content).toBe(
      'What is the refund rule for cancelling?',
    );
    expect(toolNames(h.router.streamCalls[0])).toEqual(['search_help_articles']);
    expect(toolNames(h.router.streamCalls[1])).not.toContain('search_help_articles');
    // The combine call received both answers, as data.
    const combine = h.router.runCalls[2]?.messages[0]?.content;
    expect(combine).toContain('<help_answer>\nFull refund more than 24 hours before [1].');
    expect(combine).toContain('<booking_answer>\nCancellation pending your confirmation.');
    expect(result.answer).toContain('please confirm');
    expect(result.confirmation).toMatchObject({ toolName: 'cancelLesson' });
    expect(result.multiAgent?.agentsRun).toEqual(['supervisor', 'help', 'booking']);
    expect(h.rows.map((r) => r.task)).toEqual([
      'multi_agent.router',
      'multi_agent.supervisor',
      'multi_agent.help',
      'multi_agent.booking',
      'multi_agent.supervisor',
    ]);
    expect(new Set(h.rows.map((r) => r.requestId))).toEqual(new Set(['req-1']));
  });

  it('mixed with 3+ dependent steps hands the request to plan_and_act', async () => {
    const h = harness();
    h.router.replies = [route('mixed'), split('refunds?', 'find, check, book', 3)];

    const result = await ask(h, student, 'Find the cheapest tutor, check Monday, book it');

    expect(h.delegated).toBe(1);
    expect(result.answer).toBe('Planned answer.');
    expect(result.multiAgent).toMatchObject({
      delegatedTo: 'plan_and_act',
      agentsRun: ['supervisor', 'plan_and_act'],
    });
    expect(h.router.streamCalls).toHaveLength(0);
  });

  it('out_of_scope: one short answer, no tools', async () => {
    const h = harness();
    h.router.replies = [
      route('out_of_scope'),
      "I can't help with the weather, but I can with lessons.",
    ];

    const result = await ask(h, student, 'Weather?');

    expect(result.answer).toContain("can't help with the weather");
    expect(h.router.runCalls[1]?.tools).toBeUndefined();
    expect(h.router.streamCalls).toHaveLength(0);
  });

  it('the token budget stops the run before the next agent', async () => {
    const h = harness(15);
    h.router.replies = [route('booking')];

    const result = await ask(h, student, 'List my lessons');

    expect(result.answer).toContain('too big');
    expect(result.multiAgent?.stoppedByBudget).toBe(true);
    expect(h.router.streamCalls).toHaveLength(0);
  });
});
