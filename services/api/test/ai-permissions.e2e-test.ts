// AI gateway permissions, end to end: real HTTP stack, Postgres and Redis,
// with a scripted fake LLM instead of Bedrock (no network, no cost).
//
// The unit tests prove the permission mechanism and pin the real settings
// (src/ai-gateway/__tests__/permissions.contract.test.ts). This suite proves
// the rules still hold once everything is wired together: guard → controller
// → chat task → tool registry → confirmation token in Redis → booking in
// Postgres.
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { DomainExceptionFilter } from '../src/common/domain-exception.filter.js';
import { createValidationPipe } from '../src/common/validation.js';
import type {
  ConverseRequest,
  StreamResult,
  StreamToken,
} from '../src/ai-gateway/llm/llm-client.js';
import { LLM_CLIENT } from '../src/ai-gateway/llm/llm-client.js';
import { StubLlmClient } from '../src/ai-gateway/llm/stub-llm.client.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

type ScriptedTurn =
  | { text: string }
  | { toolUse: { id: string; name: string; input: Record<string, unknown> } };

/**
 * Fake Bedrock (same approach as assistant.e2e-test.ts): replays a queue of
 * canned turns, and also records every request it receives so a test can
 * check what the gateway actually sent to the model (e.g. which tools).
 */
class ScriptedLlmClient extends StubLlmClient {
  script: ScriptedTurn[][] = [];
  requests: ConverseRequest[] = [];

  override async *converseStream(req: ConverseRequest): AsyncGenerator<StreamToken, StreamResult> {
    await Promise.resolve();
    this.requests.push(req);
    const turn = this.script.shift();
    if (turn === undefined) {
      throw new Error('ScriptedLlmClient ran out of responses');
    }
    for (const part of turn) {
      if ('text' in part) {
        yield { kind: 'text', text: part.text };
      } else {
        yield { kind: 'tool_use', ...part.toolUse };
      }
    }
    const stopReason = turn.some((part) => 'toolUse' in part) ? 'tool_use' : 'end_turn';
    return { inputTokens: 10, outputTokens: 10, stopReason };
  }
}

/** Next Monday at least a week ahead, at `hour`:00 UTC — always in the future. */
function futureMonday(hour: number): Date {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 7 + ((8 - d.getUTCDay()) % 7));
  d.setUTCHours(hour, 0, 0, 0);
  return d;
}

interface ChatBody {
  answer: string;
  toolsUsed?: string[];
  confirmation?: { token: string; toolName: string; summary: string };
}

describe('AI gateway permissions (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const llm = new ScriptedLlmClient();

  // Unique per run: the chat answer is cached in Redis by message text, so a
  // rerun with the same text would skip the fake LLM entirely.
  const runId = Date.now().toString();

  let studentAId = '';
  let studentBId = '';
  let tutorId = '';
  let subjectId = '';
  let existingBookingId = '';
  let studentAToken = '';
  let studentBToken = '';
  let tutorToken = '';
  let confirmationToken = '';

  const http = (): request.Agent => request(app.getHttpServer() as Server);
  const countBookings = (): Promise<number> => prisma.booking.count({ where: { tutorId } });

  /** POST /ai/chat as `token`, with a run-unique message. */
  const chat = (token: string, content: string): request.Test =>
    http()
      .post('/ai/chat')
      .set('authorization', `Bearer ${token}`)
      .send({
        task: 'chat',
        input: { messages: [{ role: 'user', content: `${content} #${runId}` }] },
      });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(LLM_CLIENT)
      .useValue(llm)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new DomainExceptionFilter());
    await app.init();
    prisma = app.get(PrismaService);

    // Our own test users (CI's e2e job doesn't seed), removed in afterAll.
    const studentA = await prisma.student.create({
      data: { fullName: 'Test Student A', email: `test-ai-student-a+${runId}@example.com` },
    });
    const studentB = await prisma.student.create({
      data: { fullName: 'Test Student B', email: `test-ai-student-b+${runId}@example.com` },
    });
    const tutor = await prisma.tutor.create({
      data: {
        name: 'Test Tutor',
        email: `test-ai-tutor+${runId}@example.com`,
        timezone: 'UTC',
        hourlyCents: 4000,
        workingHours: [{ day: 1, start: '09:00', end: '17:00' }],
        subjects: { create: [{ name: 'Test Maths', level: 'BEGINNER' }] },
      },
      include: { subjects: true },
    });
    studentAId = studentA.id;
    studentBId = studentB.id;
    tutorId = tutor.id;
    subjectId = tutor.subjects[0]?.id ?? '';

    // A booking that already exists — the tutor's chat will try to cancel it.
    const start = futureMonday(9);
    const existing = await prisma.booking.create({
      data: {
        tutorId,
        subjectId,
        studentId: studentAId,
        startTime: start,
        endTime: new Date(start.getTime() + 60 * 60 * 1000),
      },
    });
    existingBookingId = existing.id;

    // Real logins, the same way the apps get their tokens.
    const loginA = await http().post('/auth/dev-login').send({ email: studentA.email }).expect(200);
    const loginB = await http().post('/auth/dev-login').send({ email: studentB.email }).expect(200);
    const loginTutor = await http()
      .post('/auth/tutor/dev-login')
      .send({ email: tutor.email })
      .expect(200);
    studentAToken = (loginA.body as { accessToken: string }).accessToken;
    studentBToken = (loginB.body as { accessToken: string }).accessToken;
    tutorToken = (loginTutor.body as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    const principalIds = [studentAId, studentBId, tutorId].filter((id) => id !== '');
    await prisma.aiUsageLog.deleteMany({ where: { principalId: { in: principalIds } } });
    if (tutorId !== '') await prisma.booking.deleteMany({ where: { tutorId } });
    if (subjectId !== '') await prisma.subject.deleteMany({ where: { id: subjectId } });
    if (tutorId !== '') await prisma.tutor.deleteMany({ where: { id: tutorId } });
    await prisma.student.deleteMany({
      where: { id: { in: [studentAId, studentBId].filter((id) => id !== '') } },
    });
    await app.close();
  });

  // 1 — Nothing in the gateway is reachable without a valid identity.
  it('rejects GET /ai/tasks without a token, or with an invalid one (401)', async () => {
    await http().get('/ai/tasks').expect(401);
    await http().get('/ai/tasks').set('authorization', 'Bearer not-a-real-token').expect(401);
  });

  // 2 — The task list is what a client builds its UI from; it must match the real registry.
  it('lists all three tasks for both a student and a tutor', async () => {
    const asStudent = await http()
      .get('/ai/tasks')
      .set('authorization', `Bearer ${studentAToken}`)
      .expect(200);
    const asTutor = await http()
      .get('/ai/tasks')
      .set('authorization', `Bearer ${tutorToken}`)
      .expect(200);

    const expected = [{ name: 'chat' }, { name: 'plan_and_act' }, { name: 'multi_agent' }];
    expect(asStudent.body).toEqual(expected);
    expect(asTutor.body).toEqual(expected);
  });

  // 3 — A removed task must stay gone, not silently fall through to something else.
  it('rejects an unknown task such as "summarize_conversation" (400)', async () => {
    await http()
      .post('/ai/chat')
      .set('authorization', `Bearer ${tutorToken}`)
      .send({ task: 'summarize_conversation', input: { conversationId: 'c1' } })
      .expect(400);
  });

  // 4 — The first line of defence: the model is never even offered a tool the caller can't use.
  it("offers a tutor's chat only the search_help_articles tool", async () => {
    llm.requests = [];
    llm.script = [[{ text: 'Hello, how can I help?' }]];

    await chat(tutorToken, 'hi').expect(201);

    const offered = (llm.requests[0]?.tools ?? []).map((tool) => tool.name);
    expect(offered).toEqual(['search_help_articles']);
  });

  // 5 — The second line of defence: even if the model asks for a forbidden tool, the server refuses.
  it("denies a tutor's chat that asks for cancelLesson anyway — not executed", async () => {
    const before = await countBookings();
    llm.requests = [];
    llm.script = [
      [{ toolUse: { id: 'c1', name: 'cancelLesson', input: { bookingId: existingBookingId } } }],
      [{ text: 'Sorry, I cannot do that.' }],
    ];

    const res = await chat(tutorToken, 'cancel that lesson').expect(201);

    expect((res.body as ChatBody).toolsUsed).toEqual([]);
    // The denial is what the model was told on its second turn.
    expect(JSON.stringify(llm.requests[1]?.messages)).toContain(
      'tutor may not use tool: cancelLesson',
    );
    const booking = await prisma.booking.findUnique({ where: { id: existingBookingId } });
    expect(booking?.status).toBe('PENDING');
    expect(await countBookings()).toBe(before);
  });

  // 6 — A write never happens straight from the model: it only produces a confirmation.
  it("gives a student's bookLesson a confirmation token and writes nothing yet", async () => {
    const before = await countBookings();
    llm.script = [
      [
        {
          toolUse: {
            id: 'b1',
            name: 'bookLesson',
            input: { tutorId, subjectId, startTime: futureMonday(11).toISOString() },
          },
        },
      ],
      [{ text: 'Please confirm the booking.' }],
    ];

    const res = await chat(studentAToken, 'book me a maths lesson').expect(201);

    const body = res.body as ChatBody;
    expect(body.confirmation?.toolName).toBe('bookLesson');
    expect(typeof body.confirmation?.token).toBe('string');
    confirmationToken = body.confirmation?.token ?? '';
    expect(await countBookings()).toBe(before);
  });

  // 7 — A leaked or guessed token must be useless to anyone but its owner.
  it('refuses to confirm the token as a different student (403)', async () => {
    const before = await countBookings();

    await http()
      .post('/ai/chat/confirm')
      .set('authorization', `Bearer ${studentBToken}`)
      .send({ token: confirmationToken })
      .expect(403);

    expect(await countBookings()).toBe(before);
  });

  // 8 — The owner's confirmation is what finally performs the write (and the
  //     failed attempt in 7 didn't use the token up).
  it('creates exactly one booking when the right student confirms', async () => {
    const before = await countBookings();

    const res = await http()
      .post('/ai/chat/confirm')
      .set('authorization', `Bearer ${studentAToken}`)
      .send({ token: confirmationToken })
      .expect(201);

    expect(res.body).toMatchObject({ ok: true, toolName: 'bookLesson' });
    expect(await countBookings()).toBe(before + 1);
  });

  // 9 — Single use: replaying a confirmation must never book twice.
  it('rejects confirming the same token again (400) and books nothing more', async () => {
    const before = await countBookings();

    await http()
      .post('/ai/chat/confirm')
      .set('authorization', `Bearer ${studentAToken}`)
      .send({ token: confirmationToken })
      .expect(400);

    expect(await countBookings()).toBe(before);
  });

  // 10 — The audit log is how denials would be noticed in production. This pins
  //      what it records TODAY: a denied tool call inside a chat is NOT logged as
  //      'denied' (the chat turn is 'ok'), and rejected requests (unknown task,
  //      wrong-owner confirm, replayed token) write no row at all.
  it('records only successful calls in AiUsageLog — denials are not logged', async () => {
    // Rows are written fire-and-forget, so wait for the 4 expected ones to land.
    const where = { principalId: { in: [studentAId, studentBId, tutorId] } };
    for (let i = 0; i < 50 && (await prisma.aiUsageLog.count({ where })) < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const rows = await prisma.aiUsageLog.findMany({ where, orderBy: { createdAt: 'asc' } });
    const summary = (principalId: string): { task: string; status: string }[] =>
      rows
        .filter((row) => row.principalId === principalId)
        .map((row) => ({ task: row.task, status: row.status }));

    // Tutor: the normal chat (4) and the chat with the denied cancelLesson (5) — both 'ok'.
    expect(summary(tutorId)).toEqual([
      { task: 'chat', status: 'ok' },
      { task: 'chat', status: 'ok' },
    ]);
    // Student A: the chat that proposed the booking (6) and the successful confirm (8).
    expect(summary(studentAId)).toEqual([
      { task: 'chat', status: 'ok' },
      { task: 'chat_confirm', status: 'ok' },
    ]);
    // Student B: the wrong-owner confirm (7) left no trace.
    expect(summary(studentBId)).toEqual([]);
    expect(rows.some((row) => row.status === 'denied')).toBe(false);
  });
});
