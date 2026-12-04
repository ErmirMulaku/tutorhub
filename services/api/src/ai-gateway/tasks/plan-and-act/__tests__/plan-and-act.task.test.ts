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
import type { TaskResult } from '../../task-registry.js';
import { PlanAndActTask } from '../plan-and-act.task.js';

const student: Principal = { id: 'student-1', kind: 'student' };
const tutor: Principal = { id: 'tutor-1', kind: 'tutor' };

type StreamTurn = {
  text?: string;
  toolUses?: { id: string; name: string; input: Record<string, unknown> }[];
};

/**
 * A scripted model: `planAndCheck` answers the plain calls (plan, re-plan,
 * check) in order, `act` answers the agent loop's streaming turns. Every call
 * costs 10 + 10 tokens, so budgets are easy to reason about.
 */
class ScriptedRouter {
  planAndCheck: string[] = [];
  act: StreamTurn[] = [];
  runCalls: RouterRequest[] = [];
  streamCalls: RouterRequest[] = [];

  run(_modelChain: string[], request: RouterRequest): Promise<RouterResult> {
    this.runCalls.push(request);
    const text = this.planAndCheck.shift();
    if (text === undefined) throw new Error('ScriptedRouter: no plan/check reply left');
    return Promise.resolve({
      text,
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
    const turn = this.act.shift();
    if (turn === undefined) throw new Error('ScriptedRouter: no act turn left');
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
  task: PlanAndActTask;
  router: ScriptedRouter;
  rows: UsageLogEntry[];
  executed: string[];
}

function harness(budget?: number): Harness {
  const router = new ScriptedRouter();
  const rows: UsageLogEntry[] = [];
  const executed: string[] = [];
  const config = {
    get: (key: string, fallback?: string) =>
      key === 'AI_WORKFLOW_TOKEN_BUDGET'
        ? budget === undefined
          ? fallback
          : String(budget)
        : 'stub-model',
  } as unknown as ConfigService;
  const tool = (name: string, kind: 'read' | 'write', result: unknown): ToolDefinition => ({
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
    kind,
    allowedKinds: name === 'search_help_articles' ? ['student', 'tutor'] : ['student'],
    requiresConfirmation: kind === 'write',
    execute: () => {
      executed.push(name);
      return Promise.resolve(result);
    },
    summarize: kind === 'write' ? () => `Cancel booking b2?` : undefined,
  });
  const registry = new ToolRegistryService([
    tool('search_help_articles', 'read', { result: 'none' }),
    tool('listMyLessons', 'read', {
      lessons: [{ id: 'b2', startTime: '2026-12-09T10:00:00.000Z', status: 'CONFIRMED' }],
    }),
    tool('cancelLesson', 'write', { id: 'b2', status: 'CANCELLED' }),
  ]);
  const routerService = router as unknown as ModelRouterService;
  const chat = new ChatTask(config, routerService, registry, new ConfirmationService(fakeRedis()));
  const usageLog = { record: (e: UsageLogEntry) => rows.push(e) } as unknown as UsageLogService;
  const task = new PlanAndActTask(config, routerService, registry, chat, usageLog);
  return { task, router, rows, executed };
}

function plan(tools: string[]): string {
  return JSON.stringify({
    goal: 'Help',
    steps: tools.map((tool, i) => ({ n: i + 1, tool, purpose: `use ${tool}` })),
    finalAnswerNeeds: ['the answer'],
  });
}

const OK = JSON.stringify({ ok: true, problems: [] });

function ask(h: Harness, principal: Principal, content: string): Promise<TaskResult> {
  return h.task.run({
    input: { messages: [{ role: 'user', content }] },
    principal,
    requestId: 'req-1',
  });
}

describe('PlanAndActTask', () => {
  it('plans, acts on the plan, checks, and reports every stage', async () => {
    const h = harness();
    h.router.planAndCheck = [plan(['listMyLessons']), OK];
    h.router.act = [
      { toolUses: [{ id: 'c1', name: 'listMyLessons', input: {} }] },
      { text: 'Your next lesson is Wednesday 9 December at 10:00.' },
    ];

    const result = await ask(h, student, 'When is my next lesson?');

    expect(result.answer).toBe('Your next lesson is Wednesday 9 December at 10:00.');
    expect(result.workflow).toMatchObject({
      plan: { steps: [{ n: 1, tool: 'listMyLessons' }] },
      planAttempts: 1,
      check: { ok: true, problems: [] },
      revised: false,
      stoppedByBudget: false,
    });
    expect(result.workflow?.stages.map((s) => s.stage)).toEqual(['plan', 'act', 'check']);
    // The act stage got the plan as a checklist, on top of chat's own prompt.
    expect(h.router.streamCalls[0]?.system).toContain('1. listMyLessons — use listMyLessons');
    // The checker saw the tool result as data.
    expect(h.router.runCalls[1]?.messages[0]?.content).toContain('"id":"b2"');
    // One usage row per stage, under the same request id, with no text.
    expect(h.rows.map((r) => [r.task, r.status, r.requestId])).toEqual([
      ['plan_and_act.plan', 'ok', 'req-1'],
      ['plan_and_act.act', 'ok', 'req-1'],
      ['plan_and_act.check', 'ok', 'req-1'],
    ]);
    // Usage is the sum of all stages: plan 1 call, act 2 turns, check 1 call.
    expect(result.usage.inputTokens + result.usage.outputTokens).toBe(4 * 20);
  });

  it('when the check finds a problem, one revise round fixes the answer', async () => {
    const h = harness();
    h.router.planAndCheck = [
      plan(['listMyLessons']),
      JSON.stringify({ ok: false, problems: ['9 December 2026 is a Wednesday, not a Monday.'] }),
    ];
    h.router.act = [
      { toolUses: [{ id: 'c1', name: 'listMyLessons', input: {} }] },
      { text: 'Your next lesson is Monday 9 December.' },
      { text: 'Your next lesson is Wednesday 9 December.' },
    ];

    const result = await ask(h, student, 'When is my next lesson?');

    expect(result.answer).toBe('Your next lesson is Wednesday 9 December.');
    expect(result.workflow?.revised).toBe(true);
    expect(result.workflow?.check?.ok).toBe(false);
    // The revise round saw the checker's problem and could not propose a write.
    const reviseCall = h.router.streamCalls[2];
    const lastMessage = reviseCall?.messages.at(-1)?.content;
    expect(typeof lastMessage === 'string' ? lastMessage : '').toContain('is a Wednesday');
    // The fix is written as a fresh answer, never a reply to the checker (seen in eval:plan).
    expect(typeof lastMessage === 'string' ? lastMessage : '').toContain(
      'do not mention the checker',
    );
    expect(reviseCall?.tools?.map((t) => t.name)).not.toContain('cancelLesson');
    // The failed check is logged.
    expect(h.rows.find((r) => r.task === 'plan_and_act.check')?.status).toBe('error');
  });

  it('a write is only proposed, never executed, and only the one the plan names', async () => {
    const h = harness();
    h.router.planAndCheck = [plan(['listMyLessons', 'cancelLesson']), OK];
    h.router.act = [
      { toolUses: [{ id: 'c1', name: 'listMyLessons', input: {} }] },
      { toolUses: [{ id: 'c2', name: 'cancelLesson', input: { bookingId: 'b2' } }] },
      { text: 'Please confirm below to cancel it; the others will be confirmed one by one.' },
    ];

    const result = await ask(h, student, 'Cancel all my lessons next week');

    expect(h.executed).toEqual(['listMyLessons']);
    expect(result.confirmation).toMatchObject({ toolName: 'cancelLesson' });
    expect(result.confirmation?.token).toEqual(expect.any(String));
    expect(h.router.streamCalls[0]?.tools?.map((t) => t.name)).toContain('cancelLesson');
  });

  it('a plan without a write offers no write tool to the act stage', async () => {
    const h = harness();
    h.router.planAndCheck = [plan(['listMyLessons']), OK];
    h.router.act = [{ text: 'Here you go.' }];

    await ask(h, student, 'Show my lessons');

    expect(h.router.streamCalls[0]?.tools?.map((t) => t.name)).not.toContain('cancelLesson');
  });

  it('re-plans once when a tutor plans a student tool, then succeeds', async () => {
    const h = harness();
    h.router.planAndCheck = [plan(['listMyLessons']), plan([]), OK];
    h.router.act = [{ text: "I can't book or list lessons here — that's for students." }];

    const result = await ask(h, tutor, 'Book a lesson for my student');

    expect(result.workflow?.planAttempts).toBe(2);
    // The second planning call was told exactly what was wrong.
    const replan = h.router.runCalls[1]?.messages.at(-1)?.content;
    expect(typeof replan === 'string' ? replan : '').toContain(
      'a tutor may not use tool "listMyLessons"',
    );
    expect(result.workflow?.plan?.steps).toEqual([]);
  });

  it('fails cleanly after two invalid plans, without acting', async () => {
    const h = harness();
    h.router.planAndCheck = [plan(['cancelLesson', 'cancelLesson']), 'not json'];

    const result = await ask(h, student, 'Cancel everything');

    expect(result.answer).toContain("couldn't work out a plan");
    expect(result.workflow).toMatchObject({ plan: null, planAttempts: 2 });
    expect(result.workflow?.planErrors).toEqual(['The reply was not a single JSON object.']);
    expect(h.router.streamCalls).toHaveLength(0);
    expect(h.executed).toEqual([]);
    expect(h.rows.map((r) => [r.task, r.status])).toEqual([['plan_and_act.plan', 'error']]);
  });

  it('an unreadable check reply sends the draft and logs a check error, without revising', async () => {
    const h = harness();
    h.router.planAndCheck = [plan([]), 'Looks fine to me!'];
    h.router.act = [{ text: 'Hello!' }];

    const result = await ask(h, student, 'Hi');

    expect(result.answer).toBe('Hello!');
    expect(result.workflow).toMatchObject({ checkError: true, revised: false, check: null });
    expect(h.rows.find((r) => r.task === 'plan_and_act.check')?.status).toBe('error');
  });

  describe('the token budget', () => {
    it('stops right after planning when the plan alone uses the budget', async () => {
      const h = harness(15);
      h.router.planAndCheck = [plan(['listMyLessons'])];

      const result = await ask(h, student, 'Show my lessons');

      expect(result.answer).toContain('too big');
      expect(result.workflow?.stoppedByBudget).toBe(true);
      expect(h.router.streamCalls).toHaveLength(0);
    });

    it('does not revise when the budget is used up after the check', async () => {
      // plan 20 + act 20 + check 20 = 60 > 50 → no revise round.
      const h = harness(50);
      h.router.planAndCheck = [plan([]), JSON.stringify({ ok: false, problems: ['wrong'] })];
      h.router.act = [{ text: 'Draft answer.' }];

      const result = await ask(h, student, 'Hi');

      expect(result.answer).toBe('Draft answer.');
      expect(result.workflow).toMatchObject({ stoppedByBudget: true, revised: false });
      expect(h.router.streamCalls).toHaveLength(1);
    });
  });
});
