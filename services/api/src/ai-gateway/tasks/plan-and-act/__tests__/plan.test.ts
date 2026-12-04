import { describe, expect, it } from '@jest/globals';
import type { PrincipalKind } from '../../../../auth/auth-user.js';
import type { ToolDefinition } from '../../../tools/tool-registry.js';
import { MAX_PLAN_STEPS, planChecklist, validatePlan } from '../plan.js';

function tool(name: string, kind: 'read' | 'write', allowedKinds: PrincipalKind[]): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: {},
    kind,
    allowedKinds,
    requiresConfirmation: kind === 'write',
    execute: () => Promise.resolve({}),
  };
}

// The real tool set's shape.
const ALL_TOOLS = [
  tool('search_help_articles', 'read', ['student', 'tutor']),
  tool('searchTutors', 'read', ['student']),
  tool('getAvailability', 'read', ['student']),
  tool('listMyLessons', 'read', ['student']),
  tool('bookLesson', 'write', ['student']),
  tool('cancelLesson', 'write', ['student']),
];
const forKind = (kind: PrincipalKind): ToolDefinition[] =>
  ALL_TOOLS.filter((t) => t.allowedKinds.includes(kind));

function planText(tools: string[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    goal: 'Help the user',
    steps: tools.map((name, i) => ({ n: i + 1, tool: name, purpose: `use ${name}` })),
    finalAnswerNeeds: ['an answer'],
    ...extra,
  });
}

function errorsOf(text: string, kind: PrincipalKind = 'student'): string[] {
  const result = validatePlan(text, kind, ALL_TOOLS, forKind(kind));
  return 'errors' in result ? result.errors : [];
}

describe('validatePlan', () => {
  it('accepts a valid plan with one write as the last step', () => {
    const result = validatePlan(
      planText(['searchTutors', 'getAvailability', 'bookLesson']),
      'student',
      ALL_TOOLS,
      forKind('student'),
    );
    expect(result).toEqual({
      plan: {
        goal: 'Help the user',
        steps: [
          { n: 1, tool: 'searchTutors', purpose: 'use searchTutors' },
          { n: 2, tool: 'getAvailability', purpose: 'use getAvailability' },
          { n: 3, tool: 'bookLesson', purpose: 'use bookLesson' },
        ],
        finalAnswerNeeds: ['an answer'],
      },
    });
  });

  it('accepts an empty plan (nothing to do, e.g. a refusal)', () => {
    expect(errorsOf(planText([]), 'tutor')).toEqual([]);
  });

  it('rejects a tool the caller may not use (a tutor planning listMyLessons)', () => {
    expect(errorsOf(planText(['listMyLessons']), 'tutor')).toEqual([
      'Step 1: a tutor may not use tool "listMyLessons".',
    ]);
  });

  it('rejects an unknown tool', () => {
    expect(errorsOf(planText(['deleteEverything']))).toEqual([
      'Step 1: unknown tool "deleteEverything".',
    ]);
  });

  it('rejects a write that is not the last step', () => {
    expect(errorsOf(planText(['bookLesson', 'listMyLessons']))).toEqual([
      'A write step must be the last step (it is step 1).',
    ]);
  });

  it('rejects two writes', () => {
    expect(errorsOf(planText(['listMyLessons', 'cancelLesson', 'cancelLesson']))).toContain(
      'At most one write step (got 2); propose one, the rest are confirmed one by one.',
    );
  });

  it(`rejects more than ${String(MAX_PLAN_STEPS)} steps`, () => {
    const nine = Array.from({ length: 9 }, () => 'searchTutors');
    expect(errorsOf(planText(nine))).toEqual(['At most 8 steps (got 9).']);
  });

  it('rejects steps numbered out of order and a missing purpose', () => {
    const text = JSON.stringify({
      goal: 'x',
      steps: [{ n: 2, tool: 'searchTutors', purpose: '' }],
      finalAnswerNeeds: [],
    });
    expect(errorsOf(text)).toEqual(['Step 1 must have "n": 1.', 'Step 1 needs a "purpose".']);
  });

  it('rejects a reply that is not a single JSON object, or has the wrong shape', () => {
    expect(errorsOf('Here is my plan: {"goal": "x"}')).toEqual([
      'The reply was not a single JSON object.',
    ]);
    expect(errorsOf(JSON.stringify({ goal: '', steps: 'none', finalAnswerNeeds: 'x' }))).toEqual([
      '"goal" must be a non-empty string.',
      '"finalAnswerNeeds" must be an array of strings.',
      '"steps" must be an array.',
    ]);
  });

  it('accepts a plan wrapped in a ```json fence', () => {
    expect(errorsOf(`\`\`\`json\n${planText(['searchTutors'])}\n\`\`\``)).toEqual([]);
  });
});

describe('planChecklist', () => {
  const plan = {
    goal: 'Cancel next week',
    steps: [
      { n: 1, tool: 'listMyLessons', purpose: 'find next week' },
      { n: 2, tool: 'cancelLesson', purpose: 'propose the first' },
    ],
    finalAnswerNeeds: ['refund rule'],
  };

  it('lists the steps and names the one write that may be proposed', () => {
    const text = planChecklist(plan, 'cancelLesson');
    expect(text).toContain('1. listMyLessons — find next week');
    expect(text).toContain('The only write you may propose is cancelLesson');
    expect(text).toContain('confirmed one by one');
  });

  it('forbids writes when the plan has none', () => {
    expect(planChecklist({ ...plan, steps: [] }, undefined)).toContain(
      'Do not propose any write action.',
    );
  });
});
