---
name: angular-dashboard
description: Conventions for the Angular tutor dashboard (apps/dashboard-ng, its Reviews remote apps/dashboard-reviews, and packages/dashboard-kit) — components, signals, NgRx, data loading, styles and tests.
---

# Angular dashboard conventions

Angular 22, standalone, **zoneless**, Native Federation host (`apps/dashboard-ng`) with the
Reviews page as a remote (`apps/dashboard-reviews`). Shared code lives in `packages/dashboard-kit`
(auth store + interceptor, `GraphqlClient`, `CacheTags`/`cachedQuery`, UI primitives,
`ToastService`) and is a singleton across shell and remote — put shared things there, not in
either app.

## Components

- Standalone, `changeDetection: ChangeDetectionStrategy.OnPush`, built-in control flow
  (`@if`, `@for` with `track`, `@switch`). No NgModules, no `*ngIf`.
- Inputs and outputs with `input()` / `input.required()` / `output()`, not decorators.
- Derived state with `computed()`; defaults that the user can then edit with `linkedSignal()`.
  **Don't write state inside `effect()`** — use effects only for side effects outside Angular
  (e.g. syncing the theme to `<html>`).
- Forms: typed Reactive Forms; reusable validators and the `FieldError` component; money is
  stored in cents.
- Every route is lazy (`loadComponent` / `loadChildren`). Keep the initial bundle within the
  budgets in `angular.json` — the build fails when it isn't.

## Data and state

- **"Fetch, show, save" screens** (Earnings, Marketing, Reviews, Analytics): `cachedQuery()` with the
  RTK-style tags from `CacheTags`; a mutation invalidates the tags it affects. No NgRx for these.
- **Shared, live state** (bookings, dashboard summary, auth, ui): NgRx with `createActionGroup` +
  `createFeature`, `@ngrx/entity` for collections, and **functional effects**. Pick the flattening
  operator on purpose: `switchMap` for loads (drop stale requests), `mergeMap` for independent
  mutations, `concatMap` when order matters, `exhaustMap` to ignore repeats.
- Real-time: `LiveSocketService` (socket.io as cold Observables); a live event patches the entity
  and invalidates the same tags the React app did.
- Show errors with Retry and toasts for failed mutations; never fail silently.

## Styles

- Design tokens and `.th-*` primitives are global SCSS in `src/styles/`. Component host display
  rules go in `_hosts.scss`; **any deviation from the original React CSS goes in
  `_overrides.scss`** with a comment saying why.
- RTL-safe: CSS logical properties only. Check both light and dark themes and the three accents.

## Tests

- Specs next to the file (`*.spec.ts`), Jasmine on Karma:
  `npm test -w @ermulaku/dashboard-ng` (headless Chrome). zone.js is loaded **for tests only**;
  `src/test-setup.ts` restores zoneless change detection.
- Reducers and selectors: plain function tests. Effects: call the functional effect with fakes.
  RxJS timing: marble tests with `TestScheduler`. HTTP: `HttpTestingController`. Store in
  components and guards: `MockStore` — call `resetSelectors()` after overriding.
- Cypress E2E (`apps/dashboard-ng/cypress/`) runs against a **fixture API**: every GraphQL
  operation must have a fixture; an unmocked operation fails the test on purpose.
- Typecheck covers app, specs and Cypress: `npm run typecheck -w @ermulaku/dashboard-ng`.
