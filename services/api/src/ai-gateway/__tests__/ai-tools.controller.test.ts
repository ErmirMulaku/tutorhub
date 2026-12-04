import { ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { describe, expect, it } from '@jest/globals';
import type { Response } from 'express';
import {
  AiToolsController,
  TOOL_TASK_NAME,
  WRITE_TOOLS_NOT_EXPOSED,
} from '../ai-tools.controller.js';
import type { Principal } from '../auth/principal.js';
import type { ConfigService } from '@nestjs/config';
import type { RateLimitService } from '../limits/rate-limit.service.js';
import { BookingToolsProvider } from '../tools/booking.tools.js';
import { HelpArticlesTool } from '../tools/help-articles.tool.js';
import { ToolRegistryService, type ToolDefinition } from '../tools/tool-registry.js';
import type { UsageLogEntry, UsageLogService } from '../usage/usage-log.service.js';

const student: Principal = { id: 's1', kind: 'student' };
const tutor: Principal = { id: 't1', kind: 'tutor' };

function tool(overrides: Partial<ToolDefinition> & Pick<ToolDefinition, 'name'>): ToolDefinition {
  return {
    description: `${overrides.name} tool`,
    inputSchema: { type: 'object', properties: {} },
    kind: 'read',
    allowedKinds: ['student'],
    requiresConfirmation: false,
    execute: () => Promise.resolve({ ok: true }),
    ...overrides,
  };
}

/** The real tool set's shape: one shared read tool, student read tools, student writes. */
function registry(executed: string[] = []): ToolRegistryService {
  const run = (name: string) => (): Promise<unknown> => {
    executed.push(name);
    return Promise.resolve({ ran: name });
  };
  return new ToolRegistryService([
    tool({ name: 'search_help_articles', allowedKinds: ['student', 'tutor'] }),
    tool({ name: 'listMyLessons', execute: run('listMyLessons') }),
    tool({
      name: 'searchTutors',
      execute: () => Promise.resolve({ error: 'subject must be a string.' }),
    }),
    tool({
      name: 'bookLesson',
      kind: 'write',
      requiresConfirmation: true,
      execute: run('bookLesson'),
    }),
    tool({
      name: 'cancelLesson',
      kind: 'write',
      requiresConfirmation: true,
      execute: run('cancelLesson'),
    }),
  ]);
}

function fakeLimits(allowed = true): RateLimitService {
  return {
    checkRequestRate: () => Promise.resolve({ allowed, retryAfterSec: allowed ? 0 : 42 }),
  } as unknown as RateLimitService;
}

function recordingUsageLog(rows: UsageLogEntry[]): UsageLogService {
  return { record: (entry: UsageLogEntry) => rows.push(entry) } as unknown as UsageLogService;
}

function fakeRes(headers: Record<string, string> = {}): Response {
  return {
    setHeader: (key: string, value: string) => {
      headers[key] = value;
    },
  } as unknown as Response;
}

function makeController(
  opts: { executed?: string[]; rows?: UsageLogEntry[]; allowed?: boolean } = {},
): AiToolsController {
  return new AiToolsController(
    registry(opts.executed),
    fakeLimits(opts.allowed),
    recordingUsageLog(opts.rows ?? []),
  );
}

describe('AiToolsController', () => {
  describe('GET /ai/tools', () => {
    it('a tutor only sees search_help_articles', () => {
      expect(
        makeController()
          .list(tutor)
          .map((t) => t.name),
      ).toEqual(['search_help_articles']);
    });

    it('a student sees their read tools, never a write tool', () => {
      expect(
        makeController()
          .list(student)
          .map((t) => t.name),
      ).toEqual(['search_help_articles', 'listMyLessons', 'searchTutors']);
    });

    it('returns name, description, input schema and kind', () => {
      expect(makeController().list(tutor)[0]).toEqual({
        name: 'search_help_articles',
        description: 'search_help_articles tool',
        inputSchema: { type: 'object', properties: {} },
        kind: 'read',
      });
    });
  });

  describe('POST /ai/tools/:name/execute', () => {
    it('runs a read tool for the caller and logs it as mcp_tool, without arguments', async () => {
      const executed: string[] = [];
      const rows: UsageLogEntry[] = [];
      const result = await makeController({ executed, rows }).execute(
        student,
        'listMyLessons',
        { arguments: { note: 'private text' } },
        fakeRes(),
      );

      expect(result).toEqual({
        tool: 'listMyLessons',
        isError: false,
        result: { ran: 'listMyLessons' },
      });
      expect(executed).toEqual(['listMyLessons']);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ task: TOOL_TASK_NAME, status: 'ok', principalId: 's1' });
      expect(JSON.stringify(rows[0])).not.toContain('private text');
    });

    it('passes a tool-reported problem back as isError, not an HTTP error', async () => {
      const result = await makeController().execute(student, 'searchTutors', {}, fakeRes());
      expect(result).toEqual({
        tool: 'searchTutors',
        isError: true,
        result: { error: 'subject must be a string.' },
      });
    });

    it.each(['bookLesson', 'cancelLesson'])(
      'never runs the write tool %s: 403, logged as denied',
      async (name) => {
        const executed: string[] = [];
        const rows: UsageLogEntry[] = [];
        const call = makeController({ executed, rows }).execute(student, name, {}, fakeRes());

        await expect(call).rejects.toThrow(new ForbiddenException(WRITE_TOOLS_NOT_EXPOSED));
        expect(executed).toEqual([]);
        expect(rows.map((r) => r.status)).toEqual(['denied']);
      },
    );

    it('a tutor may not run a student tool: 403', async () => {
      const executed: string[] = [];
      const call = makeController({ executed }).execute(tutor, 'listMyLessons', {}, fakeRes());
      await expect(call).rejects.toThrow(
        new ForbiddenException('tutor may not use tool: listMyLessons'),
      );
      expect(executed).toEqual([]);
    });

    it('an unknown tool is 404', async () => {
      const call = makeController().execute(student, 'deleteEverything', {}, fakeRes());
      await expect(call).rejects.toThrow(new NotFoundException('Unknown tool: deleteEverything'));
    });

    it('arguments must be a JSON object', async () => {
      const call = makeController().execute(
        student,
        'listMyLessons',
        { arguments: [1] },
        fakeRes(),
      );
      await expect(call).rejects.toThrow('"arguments" must be a JSON object.');
    });

    it('over the rate limit: 429 with Retry-After, tool not run', async () => {
      const executed: string[] = [];
      const rows: UsageLogEntry[] = [];
      const headers: Record<string, string> = {};
      const call = makeController({ executed, rows, allowed: false }).execute(
        student,
        'listMyLessons',
        {},
        fakeRes(headers),
      );

      await expect(call).rejects.toBeInstanceOf(HttpException);
      await expect(call).rejects.toMatchObject({ status: 429 });
      expect(headers['Retry-After']).toBe('42');
      expect(executed).toEqual([]);
      expect(rows.map((r) => r.status)).toEqual(['rate_limited']);
    });
  });
});

// The REAL tool definitions, built like the AI_TOOLS factory in ai-gateway.module.ts
// (fake dependencies: nothing is called). If someone makes a write tool
// reachable through /ai/tools, this fails.
describe('AiToolsController with the real tools', () => {
  const config = { get: () => 'stub' } as unknown as ConfigService;
  const realTools = new ToolRegistryService([
    new HelpArticlesTool(config, {} as never),
    ...new BookingToolsProvider({} as never, {} as never).tools,
  ]);
  const controller = new AiToolsController(realTools, fakeLimits(), recordingUsageLog([]));

  it('lists exactly the real read tools for each role, and no write tool', () => {
    expect(controller.list(tutor).map((t) => t.name)).toEqual(['search_help_articles']);
    expect(
      controller
        .list(student)
        .map((t) => t.name)
        .sort(),
    ).toEqual(['getAvailability', 'listMyLessons', 'searchTutors', 'search_help_articles']);
  });

  it.each(['bookLesson', 'cancelLesson'])('refuses to run the real write tool %s', async (name) => {
    await expect(controller.execute(student, name, {}, fakeRes())).rejects.toThrow(
      new ForbiddenException(WRITE_TOOLS_NOT_EXPOSED),
    );
  });
});
