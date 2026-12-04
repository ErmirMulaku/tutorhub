import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PrincipalKind } from '../../../auth/auth-user.js';
import type { ConverseMessage } from '../../llm/llm-client.js';
import { ModelRouterService } from '../../llm/model-router.service.js';
import { ToolRegistryService } from '../../tools/tool-registry.js';
import { UsageLogService, type UsageStatus } from '../../usage/usage-log.service.js';
import { ChatInputDto } from '../chat-input.dto.js';
import { ChatTask, type AgentLoopOptions } from '../chat.task.js';
import { modelChainFrom } from '../model-chain.js';
import type {
  TaskContext,
  TaskDefinition,
  TaskResult,
  TaskSource,
  WorkflowReport,
  WorkflowStage,
  WorkflowStageUsage,
} from '../task-registry.js';
import {
  checkSystemPrompt,
  checkUserMessage,
  parseCheck,
  reviseMessage,
  type CheckResult,
  type ToolResultRecord,
} from './check.js';
import { planChecklist, planSystemPrompt, replanMessage, validatePlan, type Plan } from './plan.js';

/** Model turns for the act stage (chat allows 5). */
const ACT_MAX_ITERATIONS = 10;
const PLAN_MAX_OUTPUT_TOKENS = 700;
const CHECK_MAX_OUTPUT_TOKENS = 500;
const DEFAULT_WORKFLOW_TOKEN_BUDGET = 30_000;

const NO_PLAN_ANSWER =
  "Sorry — I couldn't work out a plan for that request. Please try a simpler or more specific " +
  'question.';
const BUDGET_ANSWER =
  'Sorry — that request is too big for me to handle in one go. Please split it into smaller ' +
  'questions.';

/** Usage of one stage, accumulated over its model calls. */
class StageMeter {
  inputTokens = 0;
  outputTokens = 0;
  costUsd = 0;
  calls = 0;
  latencyMs = 0;
  status: UsageStatus = 'ok';

  constructor(readonly stage: WorkflowStage) {}

  add(usage: { inputTokens: number; outputTokens: number; costUsd: number }, ms: number): void {
    this.inputTokens += usage.inputTokens;
    this.outputTokens += usage.outputTokens;
    this.costUsd += usage.costUsd;
    this.calls += 1;
    this.latencyMs += ms;
  }

  get tokens(): number {
    return this.inputTokens + this.outputTokens;
  }

  report(): WorkflowStageUsage {
    return {
      stage: this.stage,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      costUsd: this.costUsd,
      latencyMs: this.latencyMs,
      calls: this.calls,
    };
  }
}

/** The text of the last user message: the request being planned and checked. */
function lastUserText(input: ChatInputDto): string {
  return [...input.messages].reverse().find((turn) => turn.role === 'user')?.content ?? '';
}

/**
 * "Plan → act → check" for bigger requests, next to the plain `chat` task.
 *
 * 1. PLAN: one model call returns a JSON plan, validated in code (only tools
 *    this caller may use, at most 8 steps, at most one write and only last).
 *    An invalid plan gets one re-plan with the reasons; then it fails cleanly.
 * 2. ACT: chat's own agent loop (same date + role context, RBAC, confirmation
 *    rule) with the plan as a checklist and up to 10 model turns. A write is
 *    only ever PROPOSED, and only the one the plan names.
 * 3. CHECK: one model call compares the draft with the request, plan and tool
 *    results. If it finds problems: ONE revise round (no writes), then the
 *    answer goes out either way.
 *
 * The result carries the plan and check (`workflow`), each stage writes its
 * own AiUsageLog row, and the whole run stops at AI_WORKFLOW_TOKEN_BUDGET.
 */
@Injectable()
export class PlanAndActTask implements TaskDefinition<ChatInputDto> {
  readonly name = 'plan_and_act' as const;
  readonly allowedKinds: PrincipalKind[] = ['student', 'tutor'];
  readonly modelChain: [string, ...string[]];
  readonly promptVersion = 1;
  readonly maxOutputTokens = PLAN_MAX_OUTPUT_TOKENS;
  readonly temperature = 0;
  readonly cacheTtlSeconds = null;
  readonly inputDto = ChatInputDto;
  private readonly tokenBudget: number;
  private readonly logger = new Logger(PlanAndActTask.name);

  constructor(
    @Inject(ConfigService) config: ConfigService,
    @Inject(ModelRouterService) private readonly router: ModelRouterService,
    @Inject(ToolRegistryService) private readonly tools: ToolRegistryService,
    @Inject(ChatTask) private readonly chat: ChatTask,
    @Inject(UsageLogService) private readonly usageLog: UsageLogService,
  ) {
    this.modelChain = modelChainFrom(config);
    const budget = Number(config.get<string>('AI_WORKFLOW_TOKEN_BUDGET', ''));
    this.tokenBudget =
      Number.isFinite(budget) && budget > 0 ? budget : DEFAULT_WORKFLOW_TOKEN_BUDGET;
  }

  async run(ctx: TaskContext<ChatInputDto>): Promise<TaskResult> {
    const now = new Date();
    const requestId = ctx.requestId ?? randomUUID();
    const meters = {
      plan: new StageMeter('plan'),
      act: new StageMeter('act'),
      check: new StageMeter('check'),
    };
    const report: WorkflowReport = {
      plan: null,
      planAttempts: 0,
      planErrors: [],
      check: null,
      checkError: false,
      revised: false,
      stoppedByBudget: false,
      stages: [],
    };
    const totalTokens = (): number => meters.plan.tokens + meters.act.tokens + meters.check.tokens;
    const overBudget = (): boolean => totalTokens() > this.tokenBudget;

    try {
      // ── 1. PLAN ──────────────────────────────────────────────────────────
      const plan = await this.makePlan(ctx, now, meters.plan, report, overBudget);
      if (plan === null) {
        meters.plan.status = 'error';
        return this.finish(
          ctx,
          requestId,
          report,
          meters,
          report.stoppedByBudget ? BUDGET_ANSWER : NO_PLAN_ANSWER,
        );
      }
      report.plan = plan;
      if (overBudget()) {
        report.stoppedByBudget = true;
        return this.finish(ctx, requestId, report, meters, BUDGET_ANSWER);
      }
      const writeStep = plan.steps.find((step) => this.tools.get(step.tool)?.kind === 'write');

      // ── 2. ACT ───────────────────────────────────────────────────────────
      const toolResults: ToolResultRecord[] = [];
      const checklist = planChecklist(plan, writeStep?.tool);
      const draft = await this.act(ctx, ctx.input.messages, meters.act, {
        extraInstructions: checklist,
        maxIterations: ACT_MAX_ITERATIONS,
        allowedWriteTool: writeStep?.tool ?? 'none',
        onToolResult: (name, args, result) => toolResults.push({ name, args, result }),
      });
      if (overBudget()) {
        report.stoppedByBudget = true;
        return this.finish(ctx, requestId, report, meters, draft.answer, draft);
      }

      // ── 3. CHECK ─────────────────────────────────────────────────────────
      const check = await this.check(ctx, now, plan, toolResults, draft, meters.check);
      if (check === undefined) {
        // The checker's reply couldn't be read: send the draft, but say so in the log.
        report.checkError = true;
        meters.check.status = 'error';
        return this.finish(ctx, requestId, report, meters, draft.answer, draft);
      }
      report.check = check;
      if (check.ok) {
        return this.finish(ctx, requestId, report, meters, draft.answer, draft);
      }
      if (overBudget()) {
        report.stoppedByBudget = true;
        meters.check.status = 'error';
        return this.finish(ctx, requestId, report, meters, draft.answer, draft);
      }

      // ── Revise once: same loop, the checker's problems, no writes ────────
      this.logger.warn(`plan_and_act check failed (${requestId}): ${check.problems.join(' | ')}`);
      const revised = await this.act(
        ctx,
        [
          ...ctx.input.messages,
          { role: 'assistant', content: draft.answer },
          { role: 'user', content: reviseMessage(check.problems) },
        ],
        meters.act,
        {
          extraInstructions: checklist,
          maxIterations: ACT_MAX_ITERATIONS,
          allowedWriteTool: 'none',
          onToolResult: (name, args, result) => toolResults.push({ name, args, result }),
        },
      );
      report.revised = true;
      // The answer goes out "regardless"; the failed check stays logged.
      meters.check.status = 'error';
      return this.finish(ctx, requestId, report, meters, revised.answer, draft, revised);
    } catch (err) {
      for (const meter of Object.values(meters)) {
        if (meter.calls > 0 && meter.status === 'ok') meter.status = 'error';
      }
      this.logStages(ctx, requestId, meters);
      throw err;
    }
  }

  /** Asks for a plan; on a rejected plan, asks once more with the reasons. */
  private async makePlan(
    ctx: TaskContext<ChatInputDto>,
    now: Date,
    meter: StageMeter,
    report: WorkflowReport,
    overBudget: () => boolean,
  ): Promise<Plan | null> {
    const allowed = this.tools.listFor(ctx.principal);
    const system = planSystemPrompt(now, ctx.principal.kind, allowed);
    const messages: ConverseMessage[] = [{ role: 'user', content: lastUserText(ctx.input) }];

    for (let attempt = 1; attempt <= 2; attempt++) {
      if (overBudget()) {
        report.stoppedByBudget = true;
        return null;
      }
      const started = Date.now();
      const reply = await this.router.run(this.modelChain, {
        system,
        messages,
        maxOutputTokens: PLAN_MAX_OUTPUT_TOKENS,
        temperature: 0,
      });
      meter.add(reply, Date.now() - started);
      report.planAttempts = attempt;

      const validated = validatePlan(reply.text, ctx.principal.kind, this.tools.list(), allowed);
      if ('plan' in validated) {
        report.planErrors = [];
        return validated.plan;
      }
      report.planErrors = validated.errors;
      messages.push({ role: 'assistant', content: reply.text });
      messages.push({ role: 'user', content: replanMessage(validated.errors) });
    }
    return null;
  }

  /** Runs chat's agent loop with these options; adds its usage to the act stage. */
  private async act(
    ctx: TaskContext<ChatInputDto>,
    messages: ChatInputDto['messages'],
    meter: StageMeter,
    options: AgentLoopOptions,
  ): Promise<TaskResult> {
    const started = Date.now();
    const stream = this.chat.runStream({ ...ctx, input: { messages } }, undefined, options);
    let next = await stream.next();
    while (!next.done) {
      next = await stream.next();
    }
    meter.add(next.value.usage, Date.now() - started);
    return next.value;
  }

  private async check(
    ctx: TaskContext<ChatInputDto>,
    now: Date,
    plan: Plan,
    toolResults: ToolResultRecord[],
    draft: TaskResult,
    meter: StageMeter,
  ): Promise<CheckResult | undefined> {
    const started = Date.now();
    const reply = await this.router.run(this.modelChain, {
      system: checkSystemPrompt(now, ctx.principal.kind),
      messages: [
        {
          role: 'user',
          content: checkUserMessage({
            request: lastUserText(ctx.input),
            plan,
            toolResults,
            proposedAction: draft.confirmation?.summary,
            draft: draft.answer,
          }),
        },
      ],
      maxOutputTokens: CHECK_MAX_OUTPUT_TOKENS,
      temperature: 0,
    });
    meter.add(reply, Date.now() - started);
    const check = parseCheck(reply.text);
    if (check === undefined) {
      // Only the start, to debug the format; never the user's data in full.
      this.logger.warn(`plan_and_act check reply unreadable: ${reply.text.slice(0, 200)}`);
    }
    return check;
  }

  /** Builds the result (usage summed over all stages) and logs one row per stage. */
  private finish(
    ctx: TaskContext<ChatInputDto>,
    requestId: string,
    report: WorkflowReport,
    meters: Record<WorkflowStage, StageMeter>,
    answer: string,
    draft?: TaskResult,
    revised?: TaskResult,
  ): TaskResult {
    report.stages = Object.values(meters)
      .filter((meter) => meter.calls > 0)
      .map((meter) => meter.report());
    this.logStages(ctx, requestId, meters);

    const sources = new Map<string, TaskSource>();
    for (const source of [...(draft?.sources ?? []), ...(revised?.sources ?? [])]) {
      sources.set(`${source.articleId}#${String(source.n)}`, source);
    }
    const toolsUsed = [...(draft?.toolsUsed ?? []), ...(revised?.toolsUsed ?? [])];
    return {
      answer,
      model: revised?.model ?? draft?.model ?? this.modelChain[0],
      usage: {
        inputTokens: meters.plan.inputTokens + meters.act.inputTokens + meters.check.inputTokens,
        outputTokens:
          meters.plan.outputTokens + meters.act.outputTokens + meters.check.outputTokens,
        costUsd: meters.plan.costUsd + meters.act.costUsd + meters.check.costUsd,
      },
      sources: sources.size > 0 ? [...sources.values()] : undefined,
      toolsUsed,
      // Only the first act may propose a write; the revise round can't.
      confirmation: draft?.confirmation,
      cacheable: false,
      workflow: report,
    };
  }

  private logStages(
    ctx: TaskContext<ChatInputDto>,
    requestId: string,
    meters: Record<WorkflowStage, StageMeter>,
  ): void {
    for (const meter of Object.values(meters)) {
      if (meter.calls === 0) continue;
      // Tokens and cost only — never the request, plan or answer text.
      this.usageLog.record({
        requestId,
        principalKind: ctx.principal.kind,
        principalId: ctx.principal.id,
        task: `${this.name}.${meter.stage}`,
        model: this.modelChain[0],
        promptVersion: this.promptVersion,
        inputTokens: meter.inputTokens,
        outputTokens: meter.outputTokens,
        costUsd: meter.costUsd,
        latencyMs: meter.latencyMs,
        cacheHit: false,
        status: meter.status,
      });
    }
  }
}
