import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PrincipalKind } from '../../../auth/auth-user.js';
import { ModelRouterService } from '../../llm/model-router.service.js';
import { ToolRegistryService } from '../../tools/tool-registry.js';
import { UsageLogService, type UsageStatus } from '../../usage/usage-log.service.js';
import { ChatInputDto } from '../chat-input.dto.js';
import { ChatTask, type AgentLoopOptions } from '../chat.task.js';
import { modelChainFrom } from '../model-chain.js';
import { PlanAndActTask } from '../plan-and-act/plan-and-act.task.js';
import type {
  AgentCallUsage,
  AgentName,
  MultiAgentReport,
  TaskContext,
  TaskDefinition,
  TaskResult,
  TaskUsage,
} from '../task-registry.js';
import {
  BOOKING_PART_FAILED,
  HELP_PART_FAILED,
  TUTOR_BOOKING_REFUSAL,
  bookingAgentPrompt,
  combineMessage,
  combinePrompt,
  helpAgentPrompt,
  outOfScopePrompt,
  parseRoute,
  parseSplit,
  routerPrompt,
  splitPrompt,
  type Route,
} from './agents.js';

const HELP_TOOL = 'search_help_articles';
/** The supervisor hands a request with this many dependent steps to plan_and_act. */
const DELEGATE_AT_STEPS = 3;
const DEFAULT_TOKEN_BUDGET = 30_000;
const BUDGET_ANSWER =
  'Sorry — that request is too big for me to handle in one go. Please split it into smaller ' +
  'questions.';

/**
 * What one specialist produced. It isn't written to the report yet: the
 * supervisor runs two at once and records them in a fixed order afterwards
 * ({@link MultiAgentTask.recordAgent}).
 */
interface AgentAnswer {
  agent: 'help' | 'booking';
  answer: string;
  result?: TaskResult;
  /** It answered (a tutor's refusal counts); false when the budget stopped it first. */
  answered: boolean;
  /** Its model calls' usage and timing; absent when it made none. */
  call?: { usage: TaskUsage; started: number; finished: number };
}

/** `Promise.allSettled` for one promise: the sequential mode settles them one by one. */
async function settled<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
  try {
    return { status: 'fulfilled', value: await promise };
  } catch (reason) {
    return { status: 'rejected', reason };
  }
}

/** Logs "<agent> agent failed" text for a rejected specialist. */
function failureText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function lastUserText(input: ChatInputDto): string {
  return [...input.messages].reverse().find((turn) => turn.role === 'user')?.content ?? '';
}

/**
 * A small team of agents for one request (next to `chat` and `plan_and_act`):
 *
 * - ROUTER: one cheap call picks help | booking | mixed | out_of_scope. It only
 *   chooses a path; it can't grant anything. Unreadable → "mixed".
 * - HELP AGENT: chat's loop with only search_help_articles and a focused prompt.
 * - BOOKING AGENT: chat's loop with only the booking tools this caller may use
 *   (none for a tutor → a polite refusal without a model call). Writes are
 *   proposals only, at most one per turn — chat's own rule.
 * - SUPERVISOR ("mixed"): splits the request into a help question and a
 *   booking question, runs those agents (they never see each other's tools)
 *   and writes one combined answer — or hands a request with 3+ dependent
 *   steps to plan_and_act.
 * - OUT_OF_SCOPE: one short polite answer, no tools.
 *
 * Each model call writes its own AiUsageLog row, the result reports the route
 * and the agents that ran, and MULTI_AGENT_TOKEN_BUDGET caps the whole run.
 */
@Injectable()
export class MultiAgentTask implements TaskDefinition<ChatInputDto> {
  readonly name = 'multi_agent' as const;
  readonly allowedKinds: PrincipalKind[] = ['student', 'tutor'];
  readonly modelChain: [string, ...string[]];
  readonly promptVersion = 2;
  readonly maxOutputTokens = 600;
  readonly temperature = 0;
  readonly cacheTtlSeconds = null;
  readonly inputDto = ChatInputDto;
  private readonly routerModelChain: [string, ...string[]];
  private readonly tokenBudget: number;
  /** MULTI_AGENT_PARALLEL=false runs the mixed route's specialists one after another. */
  private readonly parallel: boolean;
  private readonly logger = new Logger(MultiAgentTask.name);

  constructor(
    @Inject(ConfigService) config: ConfigService,
    @Inject(ModelRouterService) private readonly router: ModelRouterService,
    @Inject(ToolRegistryService) private readonly tools: ToolRegistryService,
    @Inject(ChatTask) private readonly chat: ChatTask,
    @Inject(PlanAndActTask) private readonly planAndAct: PlanAndActTask,
    @Inject(UsageLogService) private readonly usageLog: UsageLogService,
  ) {
    this.modelChain = modelChainFrom(config);
    const routerModel = config.get<string>('MULTI_AGENT_ROUTER_MODEL_ID', '');
    this.routerModelChain = routerModel === '' ? this.modelChain : [routerModel];
    const budget = Number(config.get<string>('MULTI_AGENT_TOKEN_BUDGET', ''));
    this.tokenBudget = Number.isFinite(budget) && budget > 0 ? budget : DEFAULT_TOKEN_BUDGET;
    this.parallel = config.get<string>('MULTI_AGENT_PARALLEL', 'true') !== 'false';
  }

  async run(ctx: TaskContext<ChatInputDto>): Promise<TaskResult> {
    const run = new TeamRun(ctx, ctx.requestId ?? randomUUID(), this.tokenBudget);
    try {
      const { route, reason, fallback } = await this.route(run);
      run.report.route = route;
      run.report.routerReason = reason;
      run.report.routerFallback = fallback;

      let parts: { answer: string; help?: TaskResult; booking?: TaskResult };
      if (route === 'help') {
        const help = this.recordAgent(run, await this.helpAgent(run, ctx.input.messages));
        parts = { answer: help.answer, help: help.result };
      } else if (route === 'booking') {
        const booking = this.recordAgent(run, await this.bookingAgent(run, ctx.input.messages));
        parts = { answer: booking.answer, booking: booking.result };
      } else if (route === 'out_of_scope') {
        parts = { answer: await this.outOfScope(run) };
      } else {
        const supervised = await this.supervise(run);
        if ('delegated' in supervised) {
          return this.finish(run, supervised.delegated.answer, supervised.delegated);
        }
        parts = supervised;
      }
      return this.finish(run, parts.answer, parts.help, parts.booking);
    } catch (err) {
      this.logRows(run, 'error');
      throw err;
    }
  }

  // ── Router ───────────────────────────────────────────────────────────────

  private async route(run: TeamRun): Promise<{ route: Route; reason: string; fallback: boolean }> {
    const started = Date.now();
    try {
      const reply = await this.router.run(this.routerModelChain, {
        system: routerPrompt(run.ctx.principal.kind),
        messages: [{ role: 'user', content: lastUserText(run.ctx.input) }],
        maxOutputTokens: 150,
        temperature: 0,
      });
      const parsed = parseRoute(reply.text);
      run.record('router', reply, started, parsed === undefined ? 'error' : 'ok');
      if (parsed !== undefined) {
        return { ...parsed, fallback: false };
      }
      this.logger.warn(`multi_agent router reply unreadable: ${reply.text.slice(0, 200)}`);
    } catch (err) {
      run.record('router', { inputTokens: 0, outputTokens: 0, costUsd: 0 }, started, 'error');
      this.logger.warn(
        `multi_agent router failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // The safest full path: the supervisor uses both specialists.
    return { route: 'mixed', reason: 'router fallback', fallback: true };
  }

  // ── Specialists ──────────────────────────────────────────────────────────

  private helpAgent(run: TeamRun, messages: ChatInputDto['messages']): Promise<AgentAnswer> {
    return this.runAgent(run, 'help', messages, {
      systemPrompt: helpAgentPrompt(new Date(), run.ctx.principal.kind),
      allowedTools: [HELP_TOOL],
      allowedWriteTool: 'none',
    });
  }

  private async bookingAgent(
    run: TeamRun,
    messages: ChatInputDto['messages'],
  ): Promise<AgentAnswer> {
    // Permissions come from the caller's role, never from the route.
    const bookingTools = this.tools
      .listFor(run.ctx.principal)
      .map((tool) => tool.name)
      .filter((name) => name !== HELP_TOOL);
    if (bookingTools.length === 0) {
      return { agent: 'booking', answer: TUTOR_BOOKING_REFUSAL, answered: true };
    }
    return this.runAgent(run, 'booking', messages, {
      systemPrompt: bookingAgentPrompt(new Date(), run.ctx.principal.kind),
      allowedTools: bookingTools,
    });
  }

  /** One specialist turn on chat's agent loop. Recorded by the caller ({@link recordAgent}). */
  private async runAgent(
    run: TeamRun,
    agent: 'help' | 'booking',
    messages: ChatInputDto['messages'],
    options: AgentLoopOptions,
  ): Promise<AgentAnswer> {
    if (run.overBudget()) {
      run.report.stoppedByBudget = true;
      return { agent, answer: BUDGET_ANSWER, answered: false };
    }
    const started = Date.now();
    const stream = this.chat.runStream({ ...run.ctx, input: { messages } }, undefined, options);
    let next = await stream.next();
    while (!next.done) {
      next = await stream.next();
    }
    return {
      agent,
      answer: next.value.answer,
      result: next.value,
      answered: true,
      call: { usage: next.value.usage, started, finished: Date.now() },
    };
  }

  /** Writes one specialist's call and its place in `agentsRun` to the report. */
  private recordAgent(run: TeamRun, outcome: AgentAnswer): AgentAnswer {
    if (outcome.call !== undefined) {
      const { usage, started, finished } = outcome.call;
      run.record(outcome.agent, usage, started, 'ok', true, finished);
    }
    if (outcome.answered) {
      run.report.agentsRun.push(outcome.agent);
    }
    return outcome;
  }

  /** A specialist that threw: an error row (no usage known) and a warning. */
  private recordFailure(
    run: TeamRun,
    agent: 'help' | 'booking',
    started: number,
    err: unknown,
  ): undefined {
    run.record(agent, { inputTokens: 0, outputTokens: 0, costUsd: 0 }, started, 'error');
    run.report.agentsFailed.push(agent);
    this.logger.warn(`multi_agent ${agent} agent failed: ${failureText(err)}`);
    return undefined;
  }

  private async outOfScope(run: TeamRun): Promise<string> {
    const started = Date.now();
    const reply = await this.router.run(this.modelChain, {
      system: outOfScopePrompt(),
      messages: [{ role: 'user', content: lastUserText(run.ctx.input) }],
      maxOutputTokens: 150,
      temperature: 0.2,
    });
    run.record('out_of_scope', reply, started, 'ok');
    run.report.agentsRun.push('out_of_scope');
    return reply.text;
  }

  // ── Supervisor ───────────────────────────────────────────────────────────

  private async supervise(
    run: TeamRun,
  ): Promise<
    { delegated: TaskResult } | { answer: string; help?: TaskResult; booking?: TaskResult }
  > {
    const request = lastUserText(run.ctx.input);
    run.report.agentsRun.push('supervisor');
    if (run.overBudget()) {
      run.report.stoppedByBudget = true;
      return { answer: BUDGET_ANSWER };
    }

    // 1. Split the request into focused questions for each specialist.
    const started = Date.now();
    const reply = await this.router.run(this.modelChain, {
      system: splitPrompt(run.ctx.principal.kind),
      messages: [{ role: 'user', content: request }],
      maxOutputTokens: 300,
      temperature: 0,
    });
    const split = parseSplit(reply.text) ?? {
      // Unreadable: both specialists get the whole request.
      helpQuestion: request,
      bookingQuestion: request,
      dependentSteps: 0,
    };
    run.record('supervisor', reply, started, parseSplit(reply.text) === undefined ? 'error' : 'ok');

    // 2. A chain of 3+ dependent steps is plan_and_act's job.
    if (split.dependentSteps >= DELEGATE_AT_STEPS) {
      const delegatedStarted = Date.now();
      const result = await this.planAndAct.run(run.ctx);
      run.record('plan_and_act', result.usage, delegatedStarted, 'ok', false);
      run.report.agentsRun.push('plan_and_act');
      run.report.delegatedTo = 'plan_and_act';
      return { delegated: result };
    }

    // 3. Each specialist gets only its own question (and only its own tools).
    const asks = (question: string | null): ChatInputDto['messages'] | undefined =>
      question === null ? undefined : [{ role: 'user', content: question }];
    const helpMessages = asks(split.helpQuestion);
    const bookingMessages = asks(split.bookingQuestion);
    if (helpMessages !== undefined && bookingMessages !== undefined) {
      return this.superviseBoth(run, request, helpMessages, bookingMessages);
    }
    const help =
      helpMessages === undefined
        ? undefined
        : this.recordAgent(run, await this.helpAgent(run, helpMessages));
    const booking =
      bookingMessages === undefined
        ? undefined
        : this.recordAgent(run, await this.bookingAgent(run, bookingMessages));
    // One specialist (or none) had a part: its answer is the answer.
    const only = help ?? booking;
    return {
      answer: only?.answer ?? (await this.outOfScope(run)),
      help: help?.result,
      booking: booking?.result,
    };
  }

  /**
   * Both specialists have a part. They don't depend on each other, so they run
   * at the same time (MULTI_AGENT_PARALLEL=false: one after another) and only
   * the combine step waits for both. Each is recorded afterwards, help then
   * booking, so the report and usage rows don't depend on which finished first.
   * If one fails, the other's answer is used and the missing part is said; if
   * both fail, the help agent's error is thrown (as before).
   */
  private async superviseBoth(
    run: TeamRun,
    request: string,
    helpMessages: ChatInputDto['messages'],
    bookingMessages: ChatInputDto['messages'],
  ): Promise<{ answer: string; help?: TaskResult; booking?: TaskResult }> {
    run.report.parallel = this.parallel;
    const started = Date.now();
    const [helpRun, bookingRun] = this.parallel
      ? await Promise.allSettled([
          this.helpAgent(run, helpMessages),
          this.bookingAgent(run, bookingMessages),
        ])
      : [
          await settled(this.helpAgent(run, helpMessages)),
          await settled(this.bookingAgent(run, bookingMessages)),
        ];

    if (helpRun.status === 'rejected' && bookingRun.status === 'rejected') {
      throw helpRun.reason;
    }
    const help =
      helpRun.status === 'fulfilled'
        ? this.recordAgent(run, helpRun.value)
        : this.recordFailure(run, 'help', started, helpRun.reason);
    const booking =
      bookingRun.status === 'fulfilled'
        ? this.recordAgent(run, bookingRun.value)
        : this.recordFailure(run, 'booking', started, bookingRun.reason);

    // One part is missing: the other's answer, and say what couldn't be done.
    if (help === undefined && booking !== undefined) {
      return { answer: `${booking.answer}\n\n${HELP_PART_FAILED}`, booking: booking.result };
    }
    if (booking === undefined && help !== undefined) {
      return { answer: `${help.answer}\n\n${BOOKING_PART_FAILED}`, help: help.result };
    }
    if (help === undefined || booking === undefined) {
      throw new Error('unreachable: both specialists failed');
    }

    // 4. One combined answer, written from both answers (as data).
    if (run.overBudget()) {
      run.report.stoppedByBudget = true;
      return {
        answer: `${help.answer}\n\n${booking.answer}`,
        help: help.result,
        booking: booking.result,
      };
    }
    const combineStarted = Date.now();
    const combined = await this.router.run(this.modelChain, {
      system: combinePrompt(),
      messages: [{ role: 'user', content: combineMessage(request, help.answer, booking.answer) }],
      maxOutputTokens: 600,
      temperature: 0.2,
    });
    run.record('supervisor', combined, combineStarted, 'ok');
    return { answer: combined.text, help: help.result, booking: booking.result };
  }

  // ── Result ───────────────────────────────────────────────────────────────

  private finish(
    run: TeamRun,
    answer: string,
    first?: TaskResult,
    second?: TaskResult,
  ): TaskResult {
    this.logRows(run);
    const results = [first, second].filter((r): r is TaskResult => r !== undefined);
    const sources = results.flatMap((r) => r.sources ?? []);
    const usage = run.report.calls.reduce<TaskUsage>(
      (sum, call) => ({
        inputTokens: sum.inputTokens + call.inputTokens,
        outputTokens: sum.outputTokens + call.outputTokens,
        costUsd: sum.costUsd + call.costUsd,
      }),
      { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    );
    return {
      answer,
      model: results[0]?.model ?? this.modelChain[0],
      usage,
      sources: sources.length > 0 ? sources : undefined,
      toolsUsed: results.flatMap((r) => r.toolsUsed ?? []),
      // Only the booking agent can propose a write, once per turn.
      confirmation: results.find((r) => r.confirmation !== undefined)?.confirmation,
      cacheable: false,
      // A hand-off keeps plan_and_act's own report next to ours.
      workflow: first?.workflow,
      multiAgent: run.report,
    };
  }

  /** One AiUsageLog row per agent model call (plan_and_act logs its own stages). */
  private logRows(run: TeamRun, forceStatus?: UsageStatus): void {
    if (run.logged) return;
    run.logged = true;
    for (const call of run.rowsToLog) {
      this.usageLog.record({
        requestId: run.requestId,
        principalKind: run.ctx.principal.kind,
        principalId: run.ctx.principal.id,
        task: `${this.name}.${call.agent}`,
        model: this.modelChain[0],
        promptVersion: this.promptVersion,
        inputTokens: call.inputTokens,
        outputTokens: call.outputTokens,
        costUsd: call.costUsd,
        latencyMs: call.latencyMs,
        cacheHit: false,
        status: forceStatus ?? call.status,
      });
    }
  }
}

/** The state of one team run: its report, usage per call, and the token budget. */
class TeamRun {
  readonly report: MultiAgentReport = {
    route: 'mixed',
    routerReason: '',
    routerFallback: false,
    agentsRun: [],
    calls: [],
    stoppedByBudget: false,
    parallel: false,
    agentsFailed: [],
  };
  readonly rowsToLog: (AgentCallUsage & { agent: AgentName; status: UsageStatus })[] = [];
  logged = false;

  constructor(
    readonly ctx: TaskContext<ChatInputDto>,
    readonly requestId: string,
    private readonly tokenBudget: number,
  ) {}

  record(
    agent: AgentName | 'plan_and_act',
    usage: TaskUsage,
    started: number,
    status: UsageStatus,
    logRow = true,
    finished = Date.now(),
  ): void {
    const call: AgentCallUsage = {
      agent,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: usage.costUsd,
      latencyMs: finished - started,
    };
    this.report.calls.push(call);
    if (logRow && agent !== 'plan_and_act') {
      this.rowsToLog.push({ ...call, agent, status });
    }
  }

  overBudget(): boolean {
    const used = this.report.calls.reduce((sum, c) => sum + c.inputTokens + c.outputTokens, 0);
    return used > this.tokenBudget;
  }
}
