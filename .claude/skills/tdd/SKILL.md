---
name: tdd
description: Test-driven development in the TutorHub monorepo. Use when adding or changing behaviour in any project (services/api, apps/dashboard-ng, packages/*) — write a failing test first, then implement, then run the related tests.
---

# TDD in TutorHub

Follow these steps in order. Don't skip step 2: a test you never saw fail proves nothing.

1. **Write the test first**, next to the code it covers (see the table below). Test the behaviour
   the user or caller sees, not private helpers.
2. **Run it and watch it fail** for the right reason (an assertion about the missing behaviour,
   not a typo or an import error). If it passes already, the test is wrong or the behaviour exists.
3. **Implement** the smallest change that makes it pass.
4. **Run the related tests**: the file's suite, then the whole project's unit tests. Then
   `lint` and `typecheck` for that project.
5. **Mutation check** for important logic: break the line you just wrote (flip a condition,
   drop a filter) and confirm at least one test fails. Restore it.

## Where tests live and how to run them

Run commands from the repo root. Each project is an npm workspace and an Nx project with the same
name.

| Project                                                    | Unit tests                                                            | Run one file / the project                         |
| ---------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------- |
| `services/api` (`@ermulaku/api`)                           | `src/**/__tests__/*.test.ts` (Jest, ESM)                              | `npm test -w @ermulaku/api -- src/path/to/file`    |
| `services/api` e2e                                         | `test/*.e2e-test.ts` — needs Postgres (and Redpanda for Kafka suites) | `npm run test:e2e -w @ermulaku/api -- test/<file>` |
| `apps/dashboard-ng`, `apps/dashboard-reviews`              | `*.spec.ts` next to the file (Jasmine on Karma)                       | `npm test -w @ermulaku/dashboard-ng`               |
| `packages/slot-engine`, `ui`, `api-client`, `services/mcp` | Jest                                                                  | `npm test -w <package name>`                       |
| Whole workspace                                            |                                                                       | `npx nx run-many -t lint typecheck test`           |

Always use `npm test` (not bare `npx jest`): the script sets `NODE_OPTIONS=--experimental-vm-modules`,
without which ESM tests fail to load. Node 22 is required.

## Rules for TutorHub tests

- **No database in unit tests.** Pass a hand-written fake (`{ findAll: () => Promise.resolve([...]) }`
  cast to the service type), as in `services/api/src/ai-gateway/tools/__tests__/booking.tools.test.ts`.
  Don't add mocking libraries.
- **Fixed clock for anything time-based**: `jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(...)`,
  and `jest.useRealTimers()` in `afterEach`. Pick a date with a known weekday and include a DST or
  timezone edge when dates are involved.
- **Races and constraints need real Postgres**: write them as e2e tests (see `booking-races.e2e-test.ts`).
- **Validation in e2e** must use the shared `createValidationPipe()` (`src/common/validation.ts`), so
  tests are as strict as production.
- Never weaken or delete an existing test to make a change pass. If an old expectation is wrong,
  say so and explain why before changing it.
