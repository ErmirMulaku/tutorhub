import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentPrincipal } from './auth/current-principal.decorator.js';
import { PrincipalGuard } from './auth/principal.guard.js';
import type { Principal } from './auth/principal.js';
import {
  CONFIRMATION_TTL_SECONDS,
  ConfirmationService,
} from './confirmation/confirmation.service.js';
import { RateLimitService } from './limits/rate-limit.service.js';
import { ToolRegistryService, type ToolDefinition } from './tools/tool-registry.js';
import { UsageLogService, type UsageStatus } from './usage/usage-log.service.js';

/** The AiUsageLog task name for direct tool calls (the MCP server uses these endpoints). */
export const TOOL_TASK_NAME = 'mcp_tool';

export interface AiToolSummary {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  kind: ToolDefinition['kind'];
}

export { CONFIRMATION_TTL_SECONDS };

/** What POST /ai/tools/:name/prepare returns when the checks pass. */
export interface PreparedToolCall {
  tool: string;
  isError: false;
  /** What will happen, for the person to confirm. */
  summary: string;
  /** Single use, bound to the caller, for POST /ai/tools/confirm. */
  token: string;
  expiresInSec: number;
}

export interface AiToolResult {
  tool: string;
  /** True when the tool reported a problem (e.g. bad arguments) as `{ error }`. */
  isError: boolean;
  result: unknown;
}

export const WRITE_TOOLS_NEED_CONFIRMATION =
  "Write tools don't run through execute: an AI client must not confirm its own actions. " +
  'Use POST /ai/tools/:name/prepare, ask the person, then POST /ai/tools/confirm.';

const CONFIRMATION_GONE = 'This confirmation has expired or was already used.';

function isToolError(result: unknown): boolean {
  return typeof result === 'object' && result !== null && 'error' in result;
}

/**
 * Lets a client run single gateway tools directly — used by the TutorHub MCP
 * server (services/mcp). Same guard, per-tool role check, rate limit and usage
 * log as the chat, so permissions stay in one place: the API.
 *
 * Reads run through `execute`. A write never does: `prepare` runs its checks
 * and returns a summary plus a single-use token (nothing changes), the client
 * asks the person (MCP elicitation), and only `confirm` with that token runs
 * it — the same tokens and rules as the chat's confirmation card.
 */
@ApiTags('ai-gateway')
@ApiBearerAuth()
@Controller('ai/tools')
@UseGuards(PrincipalGuard)
export class AiToolsController {
  constructor(
    @Inject(ToolRegistryService) private readonly tools: ToolRegistryService,
    @Inject(RateLimitService) private readonly limits: RateLimitService,
    @Inject(UsageLogService) private readonly usageLog: UsageLogService,
    @Inject(ConfirmationService) private readonly confirmations: ConfirmationService,
  ) {}

  @Get()
  @ApiOkResponse({
    description: 'The tools the caller may use, with input schemas; writes have kind "write".',
  })
  list(@CurrentPrincipal() principal: Principal): AiToolSummary[] {
    return this.tools
      .listFor(principal)
      .filter((tool) => tool.kind === 'read' || tool.prepare !== undefined)
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        kind: tool.kind,
      }));
  }

  @Post(':name/execute')
  @ApiOkResponse({ description: 'Runs one read tool for the caller: { tool, isError, result }.' })
  async execute(
    @CurrentPrincipal() principal: Principal,
    @Param('name') name: string,
    @Body() body: { arguments?: unknown } | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AiToolResult> {
    const record = this.recorder(principal, res);
    const tool = this.allowedTool(principal, name, record);
    if (tool.kind === 'write') {
      record('denied');
      throw new ForbiddenException(WRITE_TOOLS_NEED_CONFIRMATION);
    }
    const args = argumentsOf(body);
    await this.checkRate(principal, res, record);

    let result: unknown;
    try {
      result = await tool.execute(principal, args);
    } catch (err) {
      record('error');
      throw err;
    }
    record('ok');
    return { tool: tool.name, isError: isToolError(result), result };
  }

  @Post(':name/prepare')
  @ApiOkResponse({
    description:
      'Checks one write tool call and returns { summary, token } to confirm. Changes nothing.',
  })
  async prepare(
    @CurrentPrincipal() principal: Principal,
    @Param('name') name: string,
    @Body() body: { arguments?: unknown } | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PreparedToolCall | AiToolResult> {
    const record = this.recorder(principal, res);
    const tool = this.allowedTool(principal, name, record);
    if (tool.kind !== 'write') {
      record('denied');
      throw new BadRequestException(
        `${tool.name} is a read tool: use POST /ai/tools/:name/execute.`,
      );
    }
    if (tool.prepare === undefined) {
      record('denied');
      throw new ForbiddenException(`${tool.name} can only be confirmed in the chat.`);
    }
    const args = argumentsOf(body);
    await this.checkRate(principal, res, record);

    let prepared: Awaited<ReturnType<NonNullable<typeof tool.prepare>>>;
    try {
      prepared = await tool.prepare(principal, args);
    } catch (err) {
      record('error');
      throw err;
    }
    if ('error' in prepared) {
      record('ok');
      return { tool: tool.name, isError: true, result: { error: prepared.error } };
    }
    const token = await this.confirmations.create({
      principalKind: principal.kind,
      principalId: principal.id,
      toolName: tool.name,
      args,
      summary: prepared.summary,
      origin: 'mcp',
    });
    record('ok');
    return {
      tool: tool.name,
      isError: false,
      summary: prepared.summary,
      token,
      expiresInSec: CONFIRMATION_TTL_SECONDS,
    };
  }

  /**
   * Runs a write the person confirmed. Like `POST /ai/chat/confirm`, ownership
   * and the role are re-checked against the caller's own JWT before the token
   * is used, so a wrong-owner probe (or a 429) never burns it; then it is
   * invalidated, so it runs at most once.
   */
  @Post('confirm')
  @ApiOkResponse({ description: 'Runs a prepared write tool call: { tool, isError, result }.' })
  async confirm(
    @CurrentPrincipal() principal: Principal,
    @Body() body: { token?: unknown } | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AiToolResult> {
    const token = body?.token;
    if (typeof token !== 'string' || token === '') {
      throw new BadRequestException('"token" must be a non-empty string.');
    }
    const record = this.recorder(principal, res);
    const pending = await this.confirmations.get(token);
    if (pending === null) {
      throw new BadRequestException(CONFIRMATION_GONE);
    }
    if (pending.principalKind !== principal.kind || pending.principalId !== principal.id) {
      record('denied');
      throw new ForbiddenException('This confirmation does not belong to you.');
    }
    if (pending.origin !== 'mcp') {
      record('denied');
      throw new ForbiddenException('This confirmation belongs to the chat; confirm it there.');
    }
    const tool = this.allowedTool(principal, pending.toolName, record);
    await this.checkRate(principal, res, record);
    // Only the request that actually deletes the token runs the tool.
    if (!(await this.confirmations.invalidate(token))) {
      throw new BadRequestException(CONFIRMATION_GONE);
    }

    let result: unknown;
    try {
      result = await tool.execute(principal, pending.args);
    } catch (err) {
      record('error');
      throw err;
    }
    const isError = isToolError(result);
    record(isError ? 'error' : 'ok');
    return { tool: tool.name, isError, result };
  }

  /** One AiUsageLog row per call (task mcp_tool) — never the arguments or the result. */
  private recorder(principal: Principal, res: Response): (status: UsageStatus) => void {
    const requestId = randomUUID();
    res.setHeader('x-request-id', requestId);
    const startedAt = Date.now();
    return (status) => {
      this.usageLog.record({
        requestId,
        principalKind: principal.kind,
        principalId: principal.id,
        task: TOOL_TASK_NAME,
        model: null,
        promptVersion: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        latencyMs: Date.now() - startedAt,
        cacheHit: false,
        status,
      });
    };
  }

  /** The tool, if it exists (404) and this caller's role may use it (403). */
  private allowedTool(
    principal: Principal,
    name: string,
    record: (status: UsageStatus) => void,
  ): ToolDefinition {
    const tool = this.tools.get(name);
    if (tool === undefined) {
      throw new NotFoundException(`Unknown tool: ${name}`);
    }
    if (!tool.allowedKinds.includes(principal.kind)) {
      record('denied');
      throw new ForbiddenException(`${principal.kind} may not use tool: ${tool.name}`);
    }
    return tool;
  }

  /** The chat's per-minute limit: 429 with Retry-After. */
  private async checkRate(
    principal: Principal,
    res: Response,
    record: (status: UsageStatus) => void,
  ): Promise<void> {
    const rate = await this.limits.checkRequestRate(principal);
    if (!rate.allowed) {
      record('rate_limited');
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      throw new HttpException('Too many requests.', HttpStatus.TOO_MANY_REQUESTS);
    }
  }
}

function argumentsOf(body: { arguments?: unknown } | undefined): Record<string, unknown> {
  const args = body?.arguments ?? {};
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new BadRequestException('"arguments" must be a JSON object.');
  }
  return args as Record<string, unknown>;
}
