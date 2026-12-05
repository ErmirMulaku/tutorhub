import { ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { describe, expect, it } from '@jest/globals';
import type { Response } from 'express';
import {
  AiToolsController,
  CONFIRMATION_TTL_SECONDS,
  TOOL_TASK_NAME,
  WRITE_TOOLS_NEED_CONFIRMATION,
} from '../ai-tools.controller.js';
import type {
  ConfirmationService,
  StoredConfirmation,
} from '../confirmation/confirmation.service.js';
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
      prepare: (principal, args) =>
        Promise.resolve(
          args['tutorId'] === 'nobody'
            ? { error: 'Tutor not found.' }
            : { summary: `Book for ${principal.id} with ${String(args['tutorId'])}?` },
        ),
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

/** ConfirmationService over a Map: tokens are `token-1`, `token-2`, … */
function fakeConfirmations(store = new Map<string, StoredConfirmation>()): ConfirmationService {
  return {
    create: (pending: StoredConfirmation) => {
      const token = `token-${String(store.size + 1)}`;
      store.set(token, pending);
      return Promise.resolve(token);
    },
    get: (token: string) => Promise.resolve(store.get(token) ?? null),
    // Like Redis DEL: true only for the call that actually removed it.
    invalidate: (token: string) => Promise.resolve(store.delete(token)),
  } as unknown as ConfirmationService;
}

function makeController(
  opts: {
    executed?: string[];
    rows?: UsageLogEntry[];
    allowed?: boolean;
    tokens?: Map<string, StoredConfirmation>;
  } = {},
): AiToolsController {
  return new AiToolsController(
    registry(opts.executed),
    fakeLimits(opts.allowed),
    recordingUsageLog(opts.rows ?? []),
    fakeConfirmations(opts.tokens),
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

    it('a student sees their read tools, and write tools that can be prepared', () => {
      // cancelLesson here has no prepare(), so it can't be confirmed and isn't offered.
      expect(
        makeController()
          .list(student)
          .map((t) => `${t.name}:${t.kind}`),
      ).toEqual([
        'search_help_articles:read',
        'listMyLessons:read',
        'searchTutors:read',
        'bookLesson:write',
      ]);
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

        await expect(call).rejects.toThrow(new ForbiddenException(WRITE_TOOLS_NEED_CONFIRMATION));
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

describe('AiToolsController prepare + confirm (writes confirmed by a person)', () => {
  const args = { tutorId: 't1', subjectId: 'sub1', startTime: '2099-12-16T15:00:00.000Z' };

  describe('POST /ai/tools/:name/prepare', () => {
    it('runs the checks, returns the summary and a token, and changes nothing', async () => {
      const executed: string[] = [];
      const rows: UsageLogEntry[] = [];
      const tokens = new Map<string, StoredConfirmation>();

      const prepared = await makeController({ executed, rows, tokens }).prepare(
        student,
        'bookLesson',
        { arguments: args },
        fakeRes(),
      );

      expect(prepared).toEqual({
        tool: 'bookLesson',
        isError: false,
        summary: 'Book for s1 with t1?',
        token: 'token-1',
        expiresInSec: CONFIRMATION_TTL_SECONDS,
      });
      expect(executed).toEqual([]);
      // Bound to this user and this tool, marked as an MCP confirmation.
      expect(tokens.get('token-1')).toEqual({
        principalKind: 'student',
        principalId: 's1',
        toolName: 'bookLesson',
        args,
        summary: 'Book for s1 with t1?',
        origin: 'mcp',
      });
      expect(rows.map((r) => [r.task, r.status])).toEqual([[TOOL_TASK_NAME, 'ok']]);
    });

    it('a failed check is a tool error, and no token is created', async () => {
      const tokens = new Map<string, StoredConfirmation>();
      const prepared = await makeController({ tokens }).prepare(
        student,
        'bookLesson',
        { arguments: { ...args, tutorId: 'nobody' } },
        fakeRes(),
      );

      expect(prepared).toEqual({
        tool: 'bookLesson',
        isError: true,
        result: { error: 'Tutor not found.' },
      });
      expect(tokens.size).toBe(0);
    });

    it('a read tool is 400 (it runs through execute), logged as denied', async () => {
      const rows: UsageLogEntry[] = [];
      const call = makeController({ rows }).prepare(student, 'listMyLessons', {}, fakeRes());
      await expect(call).rejects.toThrow('listMyLessons is a read tool');
      expect(rows.map((r) => [r.task, r.status])).toEqual([[TOOL_TASK_NAME, 'denied']]);
    });

    it('a write tool without checks is never offered: 403', async () => {
      const call = makeController().prepare(student, 'cancelLesson', {}, fakeRes());
      await expect(call).rejects.toThrow(ForbiddenException);
    });

    it('a tutor may not prepare a student tool: 403, logged as denied', async () => {
      const rows: UsageLogEntry[] = [];
      const call = makeController({ rows }).prepare(tutor, 'bookLesson', {}, fakeRes());
      await expect(call).rejects.toThrow(
        new ForbiddenException('tutor may not use tool: bookLesson'),
      );
      expect(rows.map((r) => r.status)).toEqual(['denied']);
    });

    it('an unknown tool is 404', async () => {
      const call = makeController().prepare(student, 'deleteEverything', {}, fakeRes());
      await expect(call).rejects.toThrow(NotFoundException);
    });

    it('over the rate limit: 429, no token', async () => {
      const tokens = new Map<string, StoredConfirmation>();
      const headers: Record<string, string> = {};
      const call = makeController({ allowed: false, tokens }).prepare(
        student,
        'bookLesson',
        { arguments: args },
        fakeRes(headers),
      );
      await expect(call).rejects.toMatchObject({ status: 429 });
      expect(headers['Retry-After']).toBe('42');
      expect(tokens.size).toBe(0);
    });
  });

  describe('POST /ai/tools/confirm', () => {
    function pendingFor(
      principal: Principal,
      overrides: Partial<StoredConfirmation> = {},
    ): Map<string, StoredConfirmation> {
      return new Map([
        [
          'tok',
          {
            principalKind: principal.kind,
            principalId: principal.id,
            toolName: 'bookLesson',
            args,
            summary: 'Book?',
            origin: 'mcp',
            ...overrides,
          },
        ],
      ]);
    }

    it('runs the stored action once, with the stored arguments, and logs it', async () => {
      const executed: string[] = [];
      const rows: UsageLogEntry[] = [];
      const tokens = pendingFor(student);
      const controller = makeController({ executed, rows, tokens });

      const result = await controller.confirm(student, { token: 'tok' }, fakeRes());

      expect(result).toEqual({ tool: 'bookLesson', isError: false, result: { ran: 'bookLesson' } });
      expect(executed).toEqual(['bookLesson']);
      expect(tokens.size).toBe(0);
      expect(rows.map((r) => [r.task, r.status])).toEqual([[TOOL_TASK_NAME, 'ok']]);
      // Single use.
      await expect(controller.confirm(student, { token: 'tok' }, fakeRes())).rejects.toThrow(
        'This confirmation has expired or was already used.',
      );
      expect(executed).toEqual(['bookLesson']);
    });

    it('two confirms at the same moment: the tool runs once, the other is 400', async () => {
      const executed: string[] = [];
      const tokens = pendingFor(student);
      const controller = makeController({ executed, tokens });

      const results = await Promise.allSettled([
        controller.confirm(student, { token: 'tok' }, fakeRes()),
        controller.confirm(student, { token: 'tok' }, fakeRes()),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(executed).toEqual(['bookLesson']);
    });

    it('an unknown or expired token is 400', async () => {
      const call = makeController().confirm(student, { token: 'nope' }, fakeRes());
      await expect(call).rejects.toThrow('This confirmation has expired or was already used.');
    });

    it("someone else's token is 403 and is not burned", async () => {
      const tokens = pendingFor({ id: 's2', kind: 'student' });
      const executed: string[] = [];
      const call = makeController({ tokens, executed }).confirm(
        student,
        { token: 'tok' },
        fakeRes(),
      );

      await expect(call).rejects.toThrow(
        new ForbiddenException('This confirmation does not belong to you.'),
      );
      expect(tokens.has('tok')).toBe(true);
      expect(executed).toEqual([]);
    });

    it("a chat confirmation can't be confirmed here: 403, not burned", async () => {
      const tokens = pendingFor(student, { origin: undefined });
      const call = makeController({ tokens }).confirm(student, { token: 'tok' }, fakeRes());

      await expect(call).rejects.toThrow(ForbiddenException);
      expect(tokens.has('tok')).toBe(true);
    });

    it('over the rate limit: 429, and the token still works later', async () => {
      const tokens = pendingFor(student);
      const call = makeController({ tokens, allowed: false }).confirm(
        student,
        { token: 'tok' },
        fakeRes(),
      );

      await expect(call).rejects.toMatchObject({ status: 429 });
      expect(tokens.has('tok')).toBe(true);
    });

    it('a token must be a non-empty string', async () => {
      const call = makeController().confirm(student, { token: '' }, fakeRes());
      await expect(call).rejects.toThrow('"token" must be a non-empty string.');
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
  const controller = new AiToolsController(
    realTools,
    fakeLimits(),
    recordingUsageLog([]),
    fakeConfirmations(),
  );

  it('lists exactly the real tools for each role; tutors get no write tool', () => {
    expect(controller.list(tutor).map((t) => t.name)).toEqual(['search_help_articles']);
    expect(
      controller
        .list(student)
        .map((t) => `${t.name}:${t.kind}`)
        .sort(),
    ).toEqual([
      'bookLesson:write',
      'cancelLesson:write',
      'getAvailability:read',
      'listMyLessons:read',
      'searchTutors:read',
      'search_help_articles:read',
    ]);
  });

  it.each(['bookLesson', 'cancelLesson'])(
    'never runs the real write tool %s through execute',
    async (name) => {
      await expect(controller.execute(student, name, {}, fakeRes())).rejects.toThrow(
        new ForbiddenException(WRITE_TOOLS_NEED_CONFIRMATION),
      );
    },
  );

  it('every real write tool can be prepared (has checks and a confirmation text)', () => {
    const writes = realTools.list().filter((t) => t.kind === 'write');
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((t) => typeof t.prepare === 'function')).toBe(true);
  });
});
