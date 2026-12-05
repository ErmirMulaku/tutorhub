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
import {
  BOOKING_PART_FAILED,
  HELP_PART_FAILED,
  TUTOR_BOOKING_REFUSAL,
  parseRoute,
  parseSplit,
} from '../agents.js';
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

// ── Parallel specialists ─────────────────────────────────────────────────────

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every pending promise callback run (both agents get the chance to start). */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

type Agent = 'help' | 'booking';

/**
 * A stand-in for chat's agent loop: each specialist's turn only ends when the
 * test resolves (or rejects) its deferred. Records which agents have started.
 */
class DeferredChat {
  readonly started: Agent[] = [];
  readonly gates: Record<Agent, Deferred<TaskResult>> = {
    help: deferred<TaskResult>(),
    booking: deferred<TaskResult>(),
  };

  // eslint-disable-next-line require-yield
  async *runStream(
    _ctx: unknown,
    _signal: unknown,
    options: { allowedTools?: string[] },
  ): AsyncGenerator<StreamToken, TaskResult> {
    const agent: Agent = options.allowedTools?.includes('search_help_articles')
      ? 'help'
      : 'booking';
    this.started.push(agent);
    return await this.gates[agent].promise;
  }
}

const agentResult = (answer: string, tokens: number): TaskResult => ({
  answer,
  model: 'stub',
  usage: { inputTokens: tokens, outputTokens: tokens, costUsd: tokens / 1000 },
});
const HELP_DONE = agentResult('Full refund more than 24 hours before [1].', 100);
const BOOKING_DONE = agentResult('Cancellation pending your confirmation.', 200);

function parallelHarness(parallel?: 'true' | 'false'): {
  task: MultiAgentTask;
  router: ScriptedRouter;
  chat: DeferredChat;
  rows: UsageLogEntry[];
  warnings: string[];
} {
  const router = new ScriptedRouter();
  router.replies = [
    route('mixed'),
    split('What is the refund rule?', 'Propose cancelling my next lesson'),
    'Combined answer.',
  ];
  const rows: UsageLogEntry[] = [];
  const config = {
    get: (key: string, fallback?: string) => {
      if (key === 'MULTI_AGENT_PARALLEL') return parallel ?? fallback;
      if (key === 'MULTI_AGENT_TOKEN_BUDGET' || key === 'MULTI_AGENT_ROUTER_MODEL_ID') {
        return fallback;
      }
      return 'stub-model';
    },
  } as unknown as ConfigService;
  const tool = (name: string): ToolDefinition => ({
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
    kind: 'read',
    allowedKinds: ['student'],
    requiresConfirmation: false,
    execute: () => Promise.resolve({}),
  });
  const chat = new DeferredChat();
  const task = new MultiAgentTask(
    config,
    router as unknown as ModelRouterService,
    new ToolRegistryService([tool('search_help_articles'), tool('listMyLessons')]),
    chat as unknown as ChatTask,
    {} as PlanAndActTask,
    { record: (e: UsageLogEntry) => rows.push(e) } as unknown as UsageLogService,
  );
  const warnings: string[] = [];
  (task as unknown as { logger: { warn: (m: string) => void } }).logger = {
    warn: (message: string) => warnings.push(message),
  };
  return { task, router, chat, rows, warnings };
}

/** Rows and report without the timing fields, which differ run to run. */
function withoutTimings(result: TaskResult, rows: UsageLogEntry[]): unknown {
  const { calls, parallel: _parallel, ...report } = result.multiAgent ?? ({} as never);
  return {
    answer: result.answer,
    usage: result.usage,
    report,
    calls: calls.map(({ latencyMs: _l, ...call }) => call),
    rows: rows.map(({ latencyMs: _l, ...row }) => row),
  };
}

describe('MultiAgentTask: parallel specialists', () => {
  it('starts BOTH specialists before either has finished', async () => {
    const h = parallelHarness();
    const running = ask(h as unknown as Harness, student, 'Cancel my next lesson and the refund?');

    await settle();
    expect(h.chat.started).toEqual(['help', 'booking']);

    // Booking finishes first; only then help. Combine waits for both.
    h.chat.gates.booking.resolve(BOOKING_DONE);
    await settle();
    expect(h.router.runCalls).toHaveLength(2); // router + split, no combine yet
    h.chat.gates.help.resolve(HELP_DONE);
    const result = await running;

    expect(result.answer).toBe('Combined answer.');
    expect(result.multiAgent?.parallel).toBe(true);
    expect(result.multiAgent?.agentsFailed).toEqual([]);
  });

  it('keeps a stable order: help before booking in the report and the rows, whoever finishes first', async () => {
    const h = parallelHarness();
    const running = ask(h as unknown as Harness, student);
    await settle();
    h.chat.gates.booking.resolve(BOOKING_DONE);
    await settle();
    h.chat.gates.help.resolve(HELP_DONE);
    const result = await running;

    expect(result.multiAgent?.agentsRun).toEqual(['supervisor', 'help', 'booking']);
    expect(result.multiAgent?.calls.map((c) => c.agent)).toEqual([
      'router',
      'supervisor',
      'help',
      'booking',
      'supervisor',
    ]);
    expect(h.rows.map((r) => [r.task, r.inputTokens, r.status])).toEqual([
      ['multi_agent.router', 10, 'ok'],
      ['multi_agent.supervisor', 10, 'ok'],
      ['multi_agent.help', 100, 'ok'],
      ['multi_agent.booking', 200, 'ok'],
      ['multi_agent.supervisor', 10, 'ok'],
    ]);
  });

  it('report and usage rows have the same content as running them one after another', async () => {
    const parallel = parallelHarness('true');
    const sequential = parallelHarness('false');

    const p = ask(parallel as unknown as Harness, student);
    await settle();
    parallel.chat.gates.booking.resolve(BOOKING_DONE);
    parallel.chat.gates.help.resolve(HELP_DONE);
    const parallelResult = await p;

    const s = ask(sequential as unknown as Harness, student);
    await settle();
    sequential.chat.gates.help.resolve(HELP_DONE);
    await settle();
    sequential.chat.gates.booking.resolve(BOOKING_DONE);
    const sequentialResult = await s;

    expect(withoutTimings(parallelResult, parallel.rows)).toEqual(
      withoutTimings(sequentialResult, sequential.rows),
    );
    expect(parallelResult.multiAgent?.parallel).toBe(true);
    expect(sequentialResult.multiAgent?.parallel).toBe(false);
  });

  it('MULTI_AGENT_PARALLEL=false: booking starts only after help has finished', async () => {
    const h = parallelHarness('false');
    const running = ask(h as unknown as Harness, student);

    await settle();
    expect(h.chat.started).toEqual(['help']);
    h.chat.gates.help.resolve(HELP_DONE);
    await settle();
    expect(h.chat.started).toEqual(['help', 'booking']);
    h.chat.gates.booking.resolve(BOOKING_DONE);
    await running;
  });

  it('help fails: the booking answer is used, the gap is said, no combine call, warning logged', async () => {
    const h = parallelHarness();
    const running = ask(h as unknown as Harness, student);
    await settle();
    h.chat.gates.help.reject(new Error('Bedrock down'));
    h.chat.gates.booking.resolve(BOOKING_DONE);
    const result = await running;

    expect(result.answer).toBe(`${BOOKING_DONE.answer}\n\n${HELP_PART_FAILED}`);
    expect(h.router.runCalls).toHaveLength(2); // no combine
    expect(result.multiAgent).toMatchObject({
      agentsRun: ['supervisor', 'booking'],
      agentsFailed: ['help'],
    });
    expect(h.rows.map((r) => [r.task, r.inputTokens, r.status])).toEqual([
      ['multi_agent.router', 10, 'ok'],
      ['multi_agent.supervisor', 10, 'ok'],
      ['multi_agent.help', 0, 'error'],
      ['multi_agent.booking', 200, 'ok'],
    ]);
    expect(h.warnings.join('\n')).toContain('help agent failed: Bedrock down');
  });

  it('booking fails: the help answer is used and the booking gap is said', async () => {
    const h = parallelHarness();
    const running = ask(h as unknown as Harness, student);
    await settle();
    h.chat.gates.help.resolve(HELP_DONE);
    h.chat.gates.booking.reject(new Error('timeout'));
    const result = await running;

    expect(result.answer).toBe(`${HELP_DONE.answer}\n\n${BOOKING_PART_FAILED}`);
    expect(result.confirmation).toBeUndefined();
    expect(result.multiAgent).toMatchObject({
      agentsRun: ['supervisor', 'help'],
      agentsFailed: ['booking'],
    });
    expect(h.rows.find((r) => r.task === 'multi_agent.booking')?.status).toBe('error');
  });

  it("both fail: today's behaviour — the help agent's error is thrown and every row is an error", async () => {
    const h = parallelHarness();
    const running = ask(h as unknown as Harness, student);
    await settle();
    h.chat.gates.help.reject(new Error('help down'));
    h.chat.gates.booking.reject(new Error('booking down'));

    await expect(running).rejects.toThrow('help down');
    expect(h.rows.length).toBeGreaterThan(0);
    expect(h.rows.every((r) => r.status === 'error')).toBe(true);
  });
});
