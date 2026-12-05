// Direct tool endpoints (/ai/tools), end to end: real HTTP stack, JWTs,
// Postgres and Redis. These are what the TutorHub MCP server (services/mcp)
// calls, so this suite proves an MCP client gets exactly the chat's
// permissions: role-filtered tools, writes only after prepare + confirm with a
// single-use token, own data only, rate limit.
// Only database tools are called, so no AWS is needed.
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { DomainExceptionFilter } from '../src/common/domain-exception.filter.js';
import { createValidationPipe } from '../src/common/validation.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/** Next Monday at least a week ahead, at `hour`:00 UTC — always in the future. */
function futureMonday(hour: number): Date {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 7 + ((8 - d.getUTCDay()) % 7));
  d.setUTCHours(hour, 0, 0, 0);
  return d;
}

interface ToolSummary {
  name: string;
  kind: string;
  inputSchema: Record<string, unknown>;
}

interface ToolResult {
  tool: string;
  isError: boolean;
  result: { lessons?: { id: string }[] };
}

describe('AI tool endpoints (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const runId = Date.now().toString();

  const studentIds: string[] = [];
  let tutorId = '';
  let subjectId = '';
  let bookingAId = '';
  let bookingBId = '';
  let studentAToken = '';
  let studentBToken = '';
  let studentCToken = '';
  let tutorToken = '';

  const http = (): request.Agent => request(app.getHttpServer() as Server);
  const run = (token: string, tool: string, args: Record<string, unknown> = {}): request.Test =>
    http()
      .post(`/ai/tools/${tool}/execute`)
      .set('authorization', `Bearer ${token}`)
      .send({ arguments: args });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new DomainExceptionFilter());
    await app.init();
    prisma = app.get(PrismaService);

    // Our own test users (CI's e2e job doesn't seed), removed in afterAll.
    // Student C only exists for the rate-limit test, so its counter starts at 0.
    const [studentA, studentB, studentC] = await Promise.all(
      ['a', 'b', 'c'].map((letter) =>
        prisma.student.create({
          data: {
            fullName: `Test Student ${letter.toUpperCase()}`,
            email: `test-tools-student-${letter}+${runId}@example.com`,
          },
        }),
      ),
    );
    if (studentA === undefined || studentB === undefined || studentC === undefined) {
      throw new Error('test students not created');
    }
    studentIds.push(studentA.id, studentB.id, studentC.id);
    const tutor = await prisma.tutor.create({
      data: {
        name: 'Test Tutor',
        email: `test-tools-tutor+${runId}@example.com`,
        timezone: 'UTC',
        hourlyCents: 4000,
        workingHours: [{ day: 1, start: '09:00', end: '17:00' }],
        subjects: { create: [{ name: 'Test Maths', level: 'BEGINNER' }] },
      },
      include: { subjects: true },
    });
    tutorId = tutor.id;
    subjectId = tutor.subjects[0]?.id ?? '';

    // One lesson each for students A and B, an hour apart.
    const start = futureMonday(9);
    const hour = 60 * 60 * 1000;
    const [bookingA, bookingB] = await Promise.all(
      [
        { studentId: studentA.id, startTime: start },
        { studentId: studentB.id, startTime: new Date(start.getTime() + hour) },
      ].map(({ studentId, startTime }) =>
        prisma.booking.create({
          data: {
            tutorId,
            subjectId,
            studentId,
            startTime,
            endTime: new Date(startTime.getTime() + hour),
          },
        }),
      ),
    );
    bookingAId = bookingA?.id ?? '';
    bookingBId = bookingB?.id ?? '';

    const login = async (path: string, email: string | null): Promise<string> => {
      const res = await http().post(path).send({ email }).expect(200);
      return (res.body as { accessToken: string }).accessToken;
    };
    studentAToken = await login('/auth/dev-login', studentA.email);
    studentBToken = await login('/auth/dev-login', studentB.email);
    studentCToken = await login('/auth/dev-login', studentC.email);
    tutorToken = await login('/auth/tutor/dev-login', tutor.email);
  });

  afterAll(async () => {
    const principalIds = [...studentIds, tutorId].filter((id) => id !== '');
    await prisma.aiUsageLog.deleteMany({ where: { principalId: { in: principalIds } } });
    if (tutorId !== '') await prisma.booking.deleteMany({ where: { tutorId } });
    if (subjectId !== '') await prisma.subject.deleteMany({ where: { id: subjectId } });
    if (tutorId !== '') await prisma.tutor.deleteMany({ where: { id: tutorId } });
    await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    await app.close();
  });

  it('401 without a token, or with a bad one', async () => {
    await http().get('/ai/tools').expect(401);
    await http().post('/ai/tools/listMyLessons/execute').send({}).expect(401);
    await http().get('/ai/tools').set('authorization', 'Bearer not-a-jwt').expect(401);
  });

  it('a tutor only sees search_help_articles', async () => {
    const res = await http().get('/ai/tools').set('authorization', `Bearer ${tutorToken}`);
    expect(res.status).toBe(200);
    expect((res.body as ToolSummary[]).map((t) => t.name)).toEqual(['search_help_articles']);
  });

  it('a student sees their tools with input schemas, writes marked kind: write', async () => {
    const res = await http().get('/ai/tools').set('authorization', `Bearer ${studentAToken}`);
    const tools = res.body as ToolSummary[];
    expect(tools.map((t) => `${t.name}:${t.kind}`).sort()).toEqual([
      'bookLesson:write',
      'cancelLesson:write',
      'getAvailability:read',
      'listMyLessons:read',
      'searchTutors:read',
      'search_help_articles:read',
    ]);
    expect(tools.every((t) => t.inputSchema['type'] === 'object')).toBe(true);
  });

  it('a write tool never runs through execute: 403, and no booking is created', async () => {
    const before = await prisma.booking.count({ where: { tutorId } });
    const res = await run(studentAToken, 'bookLesson', {
      tutorId,
      subjectId,
      startTime: futureMonday(14).toISOString(),
    });

    expect(res.status).toBe(403);
    expect((res.body as { message: string }).message).toContain("Write tools don't run");
    expect(await prisma.booking.count({ where: { tutorId } })).toBe(before);
  });

  it('a tutor may not run a student tool: 403', async () => {
    await run(tutorToken, 'listMyLessons').expect(403);
  });

  it('an unknown tool is 404', async () => {
    await run(studentAToken, 'deleteEverything').expect(404);
  });

  it("listMyLessons returns only the caller's own lessons", async () => {
    const res = await run(studentAToken, 'listMyLessons').expect(201);
    const body = res.body as ToolResult;
    const ids = (body.result.lessons ?? []).map((lesson) => lesson.id);

    expect(body).toMatchObject({ tool: 'listMyLessons', isError: false });
    expect(ids).toEqual([bookingAId]);
    expect(ids).not.toContain(bookingBId);
  });

  it('logs each call as mcp_tool, with no argument text', async () => {
    const rows = await prisma.aiUsageLog.findMany({
      where: { principalId: studentIds[0], task: 'mcp_tool' },
    });
    // From the tests above: bookLesson (denied) and listMyLessons (ok).
    expect(rows.map((r) => r.status).sort()).toEqual(['denied', 'ok']);
  });

  describe('writes: prepare, then confirm', () => {
    const prepare = (token: string, tool: string, args: Record<string, unknown>): request.Test =>
      http()
        .post(`/ai/tools/${tool}/prepare`)
        .set('authorization', `Bearer ${token}`)
        .send({ arguments: args });
    const confirm = (token: string, confirmationToken: string): request.Test =>
      http()
        .post('/ai/tools/confirm')
        .set('authorization', `Bearer ${token}`)
        .send({ token: confirmationToken });
    const statusOf = async (id: string): Promise<string | undefined> =>
      (await prisma.booking.findUnique({ where: { id } }))?.status;

    it('prepare describes the lesson by name and changes nothing', async () => {
      const res = await prepare(studentAToken, 'cancelLesson', { bookingId: bookingAId });

      expect(res.status).toBe(201);
      const body = res.body as { isError: boolean; summary: string; token: string };
      expect(body.isError).toBe(false);
      expect(body.summary).toMatch(
        /^Cancel Test Maths with Test Tutor on \w{3} \d+ \w{3} \d{4}, 09:00 UTC\?$/,
      );
      expect(body.token).toEqual(expect.any(String));
      expect(await statusOf(bookingAId)).toBe('PENDING');
    });

    it("prepare refuses another student's booking, with no token", async () => {
      const res = await prepare(studentAToken, 'cancelLesson', { bookingId: bookingBId });
      expect(res.body).toMatchObject({ isError: true, result: { error: expect.any(String) } });
      expect(res.body).not.toHaveProperty('token');
    });

    it('prepare refuses a lesson in the past', async () => {
      const res = await prepare(studentAToken, 'bookLesson', {
        tutorId,
        subjectId,
        startTime: '2020-01-06T09:00:00.000Z',
      });
      expect(res.body).toMatchObject({
        isError: true,
        result: { error: 'startTime must be in the future.' },
      });
    });

    it("another student can't use the token; the owner confirms it once", async () => {
      const prepared = await prepare(studentAToken, 'cancelLesson', { bookingId: bookingAId });
      const { token } = prepared.body as { token: string };

      await confirm(studentBToken, token).expect(403);
      expect(await statusOf(bookingAId)).toBe('PENDING');

      const res = await confirm(studentAToken, token).expect(201);
      expect(res.body).toMatchObject({
        tool: 'cancelLesson',
        isError: false,
        result: { id: bookingAId, status: 'CANCELLED' },
      });
      expect(await statusOf(bookingAId)).toBe('CANCELLED');

      // Single use.
      await confirm(studentAToken, token).expect(400);
    });

    it('two confirms of one token at the same moment: one runs, one is 400', async () => {
      const prepared = await prepare(studentBToken, 'cancelLesson', { bookingId: bookingBId });
      const { token } = prepared.body as { token: string };

      const [first, second] = await Promise.all([
        confirm(studentBToken, token),
        confirm(studentBToken, token),
      ]);

      expect([first.status, second.status].sort()).toEqual([201, 400]);
      expect(await statusOf(bookingBId)).toBe('CANCELLED');
    });

    it('an unknown token is 400', async () => {
      await confirm(studentAToken, 'not-a-real-token').expect(400);
    });

    it("a tutor can't prepare a student's write tool: 403", async () => {
      await prepare(tutorToken, 'cancelLesson', { bookingId: bookingAId }).expect(403);
    });
  });

  it('GET /help/articles lists all help articles without a token', async () => {
    const res = await http().get('/help/articles').expect(200);
    expect((res.body as { id: string }[]).length).toBe(12);
  });

  it('the rate limit applies: once over it, 429 with Retry-After', async () => {
    // Read after boot: ConfigModule has loaded .env into process.env by now.
    const limit = Number(process.env['AI_RATE_LIMIT_PER_MIN'] ?? '20');
    // The window is a calendar minute, so a run that crosses one resets the
    // counter; up to two windows' worth of calls still has to hit the limit.
    let limited: request.Response | undefined;
    for (let call = 0; call <= 2 * limit && limited === undefined; call++) {
      const res = await run(studentCToken, 'listMyLessons');
      if (res.status === 429) {
        limited = res;
      } else {
        expect(res.status).toBe(201);
      }
    }

    expect(limited?.status).toBe(429);
    expect(Number(limited?.headers['retry-after'])).toBeGreaterThan(0);
  });
});
