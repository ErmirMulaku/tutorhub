// Permission contract for the REAL AI tasks and tools.
//
// The other tests in this folder use fake tasks/tools on purpose: they prove
// the mechanism works (e.g. "a student is denied a tutor-only tool"). This file
// checks the actual settings — who may use each real task/tool, whether it
// reads or writes, and whether it needs confirmation. If someone changes one
// of those, this test fails, so the change has to be made on purpose (by
// updating the table below too).
import { describe, expect, it } from '@jest/globals';
import type { ConfigService } from '@nestjs/config';
import type { PrincipalKind } from '../../auth/auth-user.js';
import { ChatTask } from '../tasks/chat.task.js';
import { MultiAgentTask } from '../tasks/multi-agent/multi-agent.task.js';
import { PlanAndActTask } from '../tasks/plan-and-act/plan-and-act.task.js';
import { BookingToolsProvider } from '../tools/booking.tools.js';
import { HelpArticlesTool } from '../tools/help-articles.tool.js';
import type { ToolDefinition } from '../tools/tool-registry.js';

// Fake dependencies only: the constructors just store them, nothing is called
// (no database, no Redis, no Bedrock).
const config = { get: () => 'stub-model' } as unknown as ConfigService;

const chat = new ChatTask(config, {} as never, {} as never, {} as never);
const planAndAct = new PlanAndActTask(config, {} as never, {} as never, chat, {} as never);
const tasks = [
  chat,
  planAndAct,
  new MultiAgentTask(config, {} as never, {} as never, chat, planAndAct, {} as never),
];

// Built the same way as the AI_TOOLS factory in ai-gateway.module.ts.
const tools: ToolDefinition[] = [
  new HelpArticlesTool(config, {} as never),
  ...new BookingToolsProvider({} as never, {} as never).tools,
];

/** Order doesn't change a permission, so compare sorted copies. */
function sorted(kinds: PrincipalKind[]): PrincipalKind[] {
  return [...kinds].sort();
}

function findTool(name: string): ToolDefinition {
  const tool = tools.find((t) => t.name === name);
  if (tool === undefined) throw new Error(`tool not registered: ${name}`);
  return tool;
}

describe('AI permission contract', () => {
  it.each<[string, PrincipalKind[]]>([
    ['chat', ['student', 'tutor']],
    ['plan_and_act', ['student', 'tutor']],
    ['multi_agent', ['student', 'tutor']],
  ])('task %s is allowed for %j', (name, allowedKinds) => {
    const task = tasks.find((t) => t.name === name);

    expect(task).toBeDefined();
    expect(sorted(task?.allowedKinds ?? [])).toEqual(sorted(allowedKinds));
  });

  it.each<[string, PrincipalKind[], 'read' | 'write', boolean]>([
    ['search_help_articles', ['student', 'tutor'], 'read', false],
    ['searchTutors', ['student'], 'read', false],
    ['getAvailability', ['student'], 'read', false],
    ['listMyLessons', ['student'], 'read', false],
    ['bookLesson', ['student'], 'write', true],
    ['cancelLesson', ['student'], 'write', true],
  ])(
    'tool %s: allowed %j, kind %s, requiresConfirmation %s',
    (name, allowedKinds, kind, requiresConfirmation) => {
      const tool = findTool(name);

      expect(sorted(tool.allowedKinds)).toEqual(sorted(allowedKinds));
      expect(tool.kind).toBe(kind);
      expect(tool.requiresConfirmation).toBe(requiresConfirmation);
    },
  );

  it('registers exactly these 3 tasks (a new task must be added to this file)', () => {
    expect(tasks.map((t) => t.name).sort()).toEqual(['chat', 'multi_agent', 'plan_and_act']);
  });

  it('every write tool requires confirmation', () => {
    const writeTools = tools.filter((t) => t.kind === 'write');

    expect(writeTools.length).toBeGreaterThan(0);
    for (const tool of writeTools) {
      expect({ name: tool.name, requiresConfirmation: tool.requiresConfirmation }).toEqual({
        name: tool.name,
        requiresConfirmation: true,
      });
    }
  });

  it('registers exactly these 6 tools (a new tool must be added to this file)', () => {
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'bookLesson',
        'cancelLesson',
        'getAvailability',
        'listMyLessons',
        'searchTutors',
        'search_help_articles',
      ].sort(),
    );
  });
});
