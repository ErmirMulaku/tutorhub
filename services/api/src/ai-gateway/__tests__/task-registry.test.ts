import { describe, expect, it } from '@jest/globals';
import type { TaskDefinition, TaskName } from '../tasks/task-registry.js';
import { TaskRegistryService } from '../tasks/task-registry.js';

// Fake names on purpose: these tests cover the registry mechanism, not the
// real tasks, so they cast past the `TaskName` union.
function fakeTask(name: string): TaskDefinition {
  return {
    name: name as TaskName,
    allowedKinds: ['student', 'tutor'],
    modelChain: ['stub-model'],
    promptVersion: 1,
    maxOutputTokens: 100,
    temperature: 0,
    cacheTtlSeconds: null,
    inputDto: class {},
    run: () =>
      Promise.resolve({
        answer: 'ok',
        model: 'stub-model',
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      }),
  };
}

describe('TaskRegistryService', () => {
  it('looks up a registered task by name', () => {
    const help = fakeTask('task_a');
    const registry = new TaskRegistryService([help, fakeTask('task_b')]);

    expect(registry.get('task_a')).toBe(help);
  });

  it('returns undefined for an unknown task name', () => {
    const registry = new TaskRegistryService([fakeTask('task_a')]);

    expect(registry.get('does_not_exist')).toBeUndefined();
  });

  it('lists every registered task', () => {
    const registry = new TaskRegistryService([fakeTask('task_a'), fakeTask('task_b')]);

    expect(registry.list().map((task) => task.name)).toEqual(['task_a', 'task_b']);
  });
});
