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

export interface AiToolResult {
  tool: string;
  /** True when the tool reported a problem (e.g. bad arguments) as `{ error }`. */
  isError: boolean;
  result: unknown;
}

export const WRITE_TOOLS_NOT_EXPOSED =
  "Write tools can't run here yet: an AI client must not confirm its own actions. " +
  'Use the chat, which asks you to confirm.';

function isToolError(result: unknown): boolean {
  return typeof result === 'object' && result !== null && 'error' in result;
}

/**
 * Lets a client run single gateway tools directly — used by the TutorHub MCP
 * server (services/mcp). Same guard, per-tool role check, rate limit and usage
 * log as the chat, so permissions stay in one place: the API. Version 1 is
 * read-only: write tools are neither listed nor run here, because only a user
 * may confirm a write (the chat's confirmation card).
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
  ) {}

  @Get()
  @ApiOkResponse({ description: 'The read tools the caller may run, with their input schemas.' })
  list(@CurrentPrincipal() principal: Principal): AiToolSummary[] {
    return this.tools
      .listFor(principal)
      .filter((tool) => tool.kind === 'read')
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
    const requestId = randomUUID();
    res.setHeader('x-request-id', requestId);
    const startedAt = Date.now();
    const record = (status: UsageStatus): void => {
      // Never the arguments or the result: they can hold personal data.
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

    const tool = this.tools.get(name);
    if (tool === undefined) {
      throw new NotFoundException(`Unknown tool: ${name}`);
    }
    if (!tool.allowedKinds.includes(principal.kind)) {
      record('denied');
      throw new ForbiddenException(`${principal.kind} may not use tool: ${tool.name}`);
    }
    if (tool.kind === 'write') {
      record('denied');
      throw new ForbiddenException(WRITE_TOOLS_NOT_EXPOSED);
    }

    const args = body?.arguments ?? {};
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      throw new BadRequestException('"arguments" must be a JSON object.');
    }

    const rate = await this.limits.checkRequestRate(principal);
    if (!rate.allowed) {
      record('rate_limited');
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      throw new HttpException('Too many requests.', HttpStatus.TOO_MANY_REQUESTS);
    }

    let result: unknown;
    try {
      result = await tool.execute(principal, args as Record<string, unknown>);
    } catch (err) {
      record('error');
      throw err;
    }
    record('ok');
    return { tool: tool.name, isError: isToolError(result), result };
  }
}
