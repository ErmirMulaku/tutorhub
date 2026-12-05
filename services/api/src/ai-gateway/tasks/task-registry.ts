import { Inject, Injectable } from '@nestjs/common';
import type { PrincipalKind } from '../../auth/auth-user.js';
import type { Principal } from '../auth/principal.js';
import type { StreamToken } from '../llm/llm-client.js';
import type { Route } from './multi-agent/agents.js';
import type { CheckResult } from './plan-and-act/check.js';
import type { Plan } from './plan-and-act/plan.js';

export type TaskName = 'chat' | 'plan_and_act' | 'multi_agent';

export interface TaskUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface TaskSource {
  n: number;
  articleId: string;
  title: string;
}

export interface PendingConfirmation {
  token: string;
  toolName: string;
  summary: string;
}

export interface TaskResult {
  answer: string;
  model: string;
  usage: TaskUsage;
  sources?: TaskSource[];
  /**
   * Tasks that call tools set this. `false` means "don't cache this result"
   * (e.g. a tool wrote user-specific data, or a write action is pending
   * confirmation) — absent is treated as cacheable.
   */
  cacheable?: boolean;
  /** Tool names invoked this turn, for transparency and tests. */
  toolsUsed?: string[];
  /** Set when a write tool is awaiting the caller's confirmation. */
  confirmation?: PendingConfirmation;
  /** Only the `plan_and_act` task sets this: its plan, check and per-stage usage. */
  workflow?: WorkflowReport;
  /** Only the `multi_agent` task sets this: its route and which agents ran. */
  multiAgent?: MultiAgentReport;
}

export type AgentName = 'router' | 'help' | 'booking' | 'supervisor' | 'out_of_scope';

export interface AgentCallUsage extends TaskUsage {
  agent: AgentName | 'plan_and_act';
  latencyMs: number;
}

export interface MultiAgentReport {
  route: Route;
  routerReason: string;
  /** True when the router's reply couldn't be read and the task fell back to "mixed". */
  routerFallback: boolean;
  /** The agents that answered, in order (a tutor's booking refusal counts, with no model call). */
  agentsRun: (AgentName | 'plan_and_act')[];
  /** One entry per model call (or per hand-off to plan_and_act), with its usage. */
  calls: AgentCallUsage[];
  /** Set when the supervisor handed a 3+ step request to plan_and_act. */
  delegatedTo?: 'plan_and_act';
  stoppedByBudget: boolean;
  /** True when the supervisor ran the help and booking agents at the same time. */
  parallel: boolean;
  /** Specialists that failed on the mixed route; the answer says which part is missing. */
  agentsFailed: ('help' | 'booking')[];
}

export type WorkflowStage = 'plan' | 'act' | 'check';

export interface WorkflowStageUsage extends TaskUsage {
  stage: WorkflowStage;
  latencyMs: number;
  /** Model calls in this stage (a re-plan, or the revise round, adds one). */
  calls: number;
}

export interface WorkflowReport {
  /** null when no valid plan was produced. */
  plan: Plan | null;
  planAttempts: number;
  /** Why the last rejected plan was rejected (empty when the plan was valid). */
  planErrors: string[];
  /** null when the check didn't run (no plan, or the budget ran out). */
  check: CheckResult | null;
  /** True when the checker's reply couldn't be read. */
  checkError: boolean;
  /** True when the answer was revised after a failed check. */
  revised: boolean;
  /** True when the workflow stopped early because it hit its token budget. */
  stoppedByBudget: boolean;
  stages: WorkflowStageUsage[];
}

/**
 * Gateway-level events a task's `runStream` may yield, layered on top of the
 * model-level {@link StreamToken} (`text` / `tool_use`) — a task that calls
 * tools (like the unified `chat` task) also reports tool-execution status so
 * the SSE controller can forward the documented `tool_call` / `tool_result` /
 * `confirmation_required` / `citations` events. Purely additive: a task that
 * never yields these is unaffected.
 */
export type ToolStatusEvent =
  | { kind: 'tool_call'; name: string }
  | { kind: 'tool_result'; name: string; ok: boolean }
  | { kind: 'confirmation_required'; token: string; toolName: string; summary: string }
  | { kind: 'citations'; sources: TaskSource[] };

export type TaskStreamEvent = StreamToken | ToolStatusEvent;

export interface TaskContext<TInput extends object = object> {
  input: TInput;
  principal: Principal;
  /** The gateway request id, so a task can log its own rows under it. */
  requestId?: string;
}

export interface TaskDefinition<TInput extends object = object> {
  name: TaskName;
  /** RBAC: which principal kinds may call this task. */
  allowedKinds: PrincipalKind[];
  /** [primary, fallback] model ids, read from config. */
  modelChain: string[];
  promptVersion: number;
  maxOutputTokens: number;
  temperature: number;
  /** null = never cache. */
  cacheTtlSeconds: number | null;
  /** Validates + shapes the raw `input` object the controller receives. */
  inputDto: new () => TInput;
  /**
   * Builds this call's cache key. Required whenever `cacheTtlSeconds` isn't
   * null. Must enforce the same data-scope checks `run()` does — a cache
   * hit skips `run()` entirely, so it's the only authorization check a
   * cached call gets.
   */
  cacheKey?(ctx: TaskContext<TInput>): Promise<string>;
  run(ctx: TaskContext<TInput>): Promise<TaskResult>;
  /**
   * Streaming counterpart to `run()`. Optional — a task without it doesn't
   * support `POST /ai/chat/stream`. `signal` fires if the client disconnects
   * (`res.on('close')`), so the task can stop paying for tokens no one will see.
   */
  runStream?(
    ctx: TaskContext<TInput>,
    signal?: AbortSignal,
  ): AsyncGenerator<TaskStreamEvent, TaskResult>;
}

/** DI token for the array of registered task definitions (see {@link AiGatewayModule}). */
export const AI_TASKS = 'AI_TASKS';

/** Looks up a {@link TaskDefinition} by name. Unknown names return `undefined`. */
@Injectable()
export class TaskRegistryService {
  private readonly tasks: Map<TaskName, TaskDefinition>;

  constructor(@Inject(AI_TASKS) tasks: TaskDefinition[]) {
    this.tasks = new Map(tasks.map((task) => [task.name, task]));
  }

  get(name: string): TaskDefinition | undefined {
    return this.tasks.get(name as TaskName);
  }

  list(): TaskDefinition[] {
    return [...this.tasks.values()];
  }
}
