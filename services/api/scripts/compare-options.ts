/**
 * `npm run eval:compare -- --task multi_agent --expected-route mixed --repeat 3`:
 * run only some tasks, only the cases that expect one route, several times
 * (latency varies run to run, so a median needs more than one sample).
 */

export const TASKS = ['chat', 'plan_and_act', 'multi_agent'] as const;
export type TaskId = (typeof TASKS)[number];

export interface CompareOptions {
  tasks: TaskId[];
  expectedRoute: string | undefined;
  repeat: number;
}

const MAX_REPEAT = 20;

function valueOf(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${flag} needs a value`);
  }
  return value;
}

function isTask(value: string): value is TaskId {
  return (TASKS as readonly string[]).includes(value);
}

export function compareOptionsFromArgs(argv: string[]): CompareOptions {
  const task = valueOf(argv, '--task');
  if (task !== undefined && !isTask(task)) {
    throw new Error(`Unknown --task "${task}"; one of ${TASKS.join(', ')}.`);
  }
  const repeatText = valueOf(argv, '--repeat') ?? '1';
  const repeat = Number(repeatText);
  if (!/^\d+$/.test(repeatText) || repeat < 1 || repeat > MAX_REPEAT) {
    throw new Error(`--repeat must be a whole number from 1 to ${String(MAX_REPEAT)}.`);
  }
  return {
    tasks: task === undefined ? [...TASKS] : [task],
    expectedRoute: valueOf(argv, '--expected-route'),
    repeat,
  };
}

export function selectByExpectedRoute<T>(
  cases: T[],
  route: string | undefined,
  acceptedRoutes: (c: T) => string[],
): T[] {
  if (route === undefined) return cases;
  const selected = cases.filter((c) => acceptedRoutes(c).includes(route));
  if (selected.length === 0) {
    throw new Error(`No cases expect the route "${route}".`);
  }
  return selected;
}

/** Median and max latency of a set of runs. */
export function latencyStats(latenciesMs: number[]): {
  medianMs: number;
  maxMs: number;
  n: number;
} {
  if (latenciesMs.length === 0) return { medianMs: 0, maxMs: 0, n: 0 };
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs =
    sorted.length % 2 === 1
      ? (sorted[mid] ?? 0)
      : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  return { medianMs, maxMs: sorted[sorted.length - 1] ?? 0, n: sorted.length };
}
