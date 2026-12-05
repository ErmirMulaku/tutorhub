import { describe, expect, it } from '@jest/globals';
import { compareOptionsFromArgs, latencyStats, selectByExpectedRoute } from '../compare-options.js';

describe('compareOptionsFromArgs', () => {
  it('defaults to every task, every case, one run', () => {
    expect(compareOptionsFromArgs([])).toEqual({
      tasks: ['chat', 'plan_and_act', 'multi_agent'],
      expectedRoute: undefined,
      repeat: 1,
    });
  });

  it('reads --task, --expected-route and --repeat', () => {
    expect(
      compareOptionsFromArgs([
        '--task',
        'multi_agent',
        '--expected-route',
        'mixed',
        '--repeat',
        '3',
      ]),
    ).toEqual({ tasks: ['multi_agent'], expectedRoute: 'mixed', repeat: 3 });
  });

  it('rejects an unknown task, a missing value and a bad repeat count', () => {
    expect(() => compareOptionsFromArgs(['--task', 'everything'])).toThrow(
      'Unknown --task "everything"; one of chat, plan_and_act, multi_agent.',
    );
    expect(() => compareOptionsFromArgs(['--expected-route'])).toThrow(
      '--expected-route needs a value',
    );
    for (const bad of ['0', '-1', '2.5', 'many', '21']) {
      expect(() => compareOptionsFromArgs(['--repeat', bad])).toThrow(
        '--repeat must be a whole number from 1 to 20',
      );
    }
  });
});

describe('selectByExpectedRoute', () => {
  const cases = [
    { id: 'a', expectedRoute: 'mixed' },
    { id: 'b', expectedRoute: ['help', 'mixed'] },
    { id: 'c', expectedRoute: 'help' },
    { id: 'd' },
  ];
  const accepted = (c: (typeof cases)[number]): string[] =>
    c.expectedRoute === undefined ? [] : ([] as string[]).concat(c.expectedRoute);

  it('keeps every case without a route filter', () => {
    expect(selectByExpectedRoute(cases, undefined, accepted)).toHaveLength(4);
  });

  it('keeps the cases that accept that route', () => {
    expect(selectByExpectedRoute(cases, 'mixed', accepted).map((c) => c.id)).toEqual(['a', 'b']);
  });

  it('rejects a route no case accepts', () => {
    expect(() => selectByExpectedRoute(cases, 'admin', accepted)).toThrow(
      'No cases expect the route "admin".',
    );
  });
});

describe('latencyStats', () => {
  it('median (middle, or the mean of the two middles) and max, in ms', () => {
    expect(latencyStats([300, 100, 200])).toEqual({ medianMs: 200, maxMs: 300, n: 3 });
    expect(latencyStats([400, 100, 300, 200])).toEqual({ medianMs: 250, maxMs: 400, n: 4 });
  });

  it('is empty-safe', () => {
    expect(latencyStats([])).toEqual({ medianMs: 0, maxMs: 0, n: 0 });
  });
});
