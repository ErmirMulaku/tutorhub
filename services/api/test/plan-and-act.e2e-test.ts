// The plan_and_act workflow end to end: real HTTP stack, JWT, Postgres and
// Redis, with a scripted fake model instead of Bedrock (no network, no cost).
// Proves that a planned booking stays a PROPOSAL: a confirmation token, no
// Booking row, and the plan + check in the response.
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
  ConverseResult,
  StreamResult,
  StreamToken,
} from '../src/ai-gateway/llm/llm-client.js';
import { LLM_CLIENT } from '../src/ai-gateway/llm/llm-client.js';
import { StubLlmClient } from '../src/ai-gateway/llm/stub-llm.client.js';
import type { WorkflowReport } from '../src/ai-gateway/tasks/task-registry.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

type StreamTurn =
  | { text: string }
  | { toolUse: { id: string; name: string; input: Record<string, unknown> } };

/** Scripted model: `replies` for plain calls (plan, check), `turns` for the agent loop. */
class ScriptedLlmClient extends StubLlmClient {
  replies: string[] = [];
  turns: StreamTurn[][] = [];

  override converse(req: ConverseRequest): Promise<ConverseResult> {
    const text = this.replies.shift();
    if (text === undefined) throw new Error('ScriptedLlmClient: no reply left');
    return Promise.resolve({ text, inputTokens: 10, outputTokens: 10, modelId: req.modelId });
  }

  override async *converseStream(): AsyncGenerator<StreamToken, StreamResult> {
    await Promise.resolve();
    const turn = this.turns.shift();
    if (turn === undefined) throw new Error('ScriptedLlmClient: no turn left');
    for (const part of turn) {
      if ('text' in part) yield { kind: 'text', text: part.text };
      else yield { kind: 'tool_use', ...part.toolUse };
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

interface WorkflowBody {
  answer: string;
  confirmation?: { token: string; toolName: string };
  workflow: WorkflowReport;
}

describe('plan_and_act (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const llm = new ScriptedLlmClient();
  const runId = Date.now().toString();
  let studentId = '';
  let tutorId = '';
  let subjectId = '';
  let token = '';

  const http = (): request.Agent => request(app.getHttpServer() as Server);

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

    const student = await prisma.student.create({
      data: { fullName: 'Test Student', email: `test-plan-student+${runId}@example.com` },
    });
    const tutor = await prisma.tutor.create({
      data: {
        name: 'Test Tutor',
        email: `test-plan-tutor+${runId}@example.com`,
        timezone: 'UTC',
        hourlyCents: 4000,
        workingHours: [{ day: 1, start: '09:00', end: '17:00' }],
        subjects: { create: [{ name: 'Test Physics', level: 'BEGINNER' }] },
      },
      include: { subjects: true },
    });
    studentId = student.id;
    tutorId = tutor.id;
    subjectId = tutor.subjects[0]?.id ?? '';
    const login = await http().post('/auth/dev-login').send({ email: student.email }).expect(200);
    token = (login.body as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    await prisma.aiUsageLog.deleteMany({ where: { principalId: studentId } });
    await prisma.booking.deleteMany({ where: { tutorId } });
    await prisma.subject.deleteMany({ where: { id: subjectId } });
    await prisma.tutor.deleteMany({ where: { id: tutorId } });
    await prisma.student.deleteMany({ where: { id: studentId } });
    await app.close();
  });

  it('a planned booking stays a proposal: token, no Booking row, plan and check returned', async () => {
    const startTime = futureMonday(10).toISOString();
    llm.replies = [
      JSON.stringify({
        goal: 'Book Physics with the tutor next Monday at 10',
        steps: [{ n: 1, tool: 'bookLesson', purpose: 'propose the booking' }],
        finalAnswerNeeds: ['the proposed time', 'that the user must confirm'],
      }),
      JSON.stringify({ ok: true, problems: [] }),
    ];
    llm.turns = [
      [{ toolUse: { id: 'c1', name: 'bookLesson', input: { tutorId, subjectId, startTime } } }],
      [{ text: 'I prepared the booking — please confirm below.' }],
    ];
    const before = await prisma.booking.count({ where: { tutorId } });

    const res = await http()
      .post('/ai/chat')
      .set('authorization', `Bearer ${token}`)
      .send({
        task: 'plan_and_act',
        input: {
          messages: [{ role: 'user', content: `Book Physics next Monday at 10 #${runId}` }],
        },
      });

    expect(res.status).toBe(201);
    const body = res.body as WorkflowBody;
    expect(body.confirmation).toMatchObject({ toolName: 'bookLesson' });
    expect(body.confirmation?.token).toEqual(expect.any(String));
    expect(body.workflow.plan?.steps.map((s) => s.tool)).toEqual(['bookLesson']);
    expect(body.workflow.check).toEqual({ ok: true, problems: [] });
    expect(await prisma.booking.count({ where: { tutorId } })).toBe(before);

    // The usage log is fire-and-forget, so give its writes a moment to land.
    let rows = await prisma.aiUsageLog.findMany({ where: { principalId: studentId } });
    for (let tries = 0; rows.length < 4 && tries < 20; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      rows = await prisma.aiUsageLog.findMany({ where: { principalId: studentId } });
    }
    expect(rows.map((r) => r.task).sort()).toEqual([
      'plan_and_act',
      'plan_and_act.act',
      'plan_and_act.check',
      'plan_and_act.plan',
    ]);
    // All four rows belong to one request.
    expect(new Set(rows.map((r) => r.requestId)).size).toBe(1);
  });
});
