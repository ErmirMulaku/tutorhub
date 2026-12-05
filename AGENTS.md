<!--
  Copy this into the repo root as AGENTS.md.
  This file is a GRADED artifact: it demonstrates the "AI-augmented workflow" requirement.
  Keep it living — update it as you build. Be specific and honest.
-->

# AI-Augmented Workflow

This project is built with an **AI-augmented engineering workflow**: AI tools (Claude Code and
GitHub Copilot) handle the mechanical work so I can move faster, while I stay fully
accountable — as a senior engineer — for the architecture, correctness, and security of every
line that ships. AI is a **force multiplier for delivery**, not an unreviewed code source.

This file documents how I work with AI and, crucially, **how I verify what it produces.**

## Principles

1. **I own the output.** Anything an agent generates is my responsibility. If I can't explain it, it doesn't merge.
2. **Plan first, generate second.** I define the architecture, contracts, and acceptance criteria (see `SPEC.md`) before any agent writes code.
3. **Small, reviewable steps.** Agents work in tight, scoped tasks tied to a single phase/PR — never "build the whole app."
4. **Verification is non-negotiable.** Generated code passes typecheck, lint, and tests, and a manual review, before commit.
5. **Security stays human-owned.** Auth, validation, secrets, and data handling are reviewed by me regardless of who drafted them.

## How I use agents

- **Scaffolding & boilerplate** — project setup, config, repetitive CRUD, test skeletons.
- **Implementation from a spec** — I hand the agent the relevant `SPEC.md` section; it drafts; I review and refine.
- **Refactoring & tests** — generating edge-case tests (e.g. the slot-engine timezone cases), then I verify they actually assert the right behavior.
- **Docs** — first drafts of READMEs / API docs, which I correct for accuracy.

## How AI-written code is verified

AI-written code goes through the same gates as my own, in this order. Each layer catches what the
one before it can miss.

1. **While Claude Code edits** (hooks in `.claude/settings.json`): after every `.ts`/`.tsx` edit,
   ESLint runs on the file and the owning Nx project is typechecked; errors go straight back to
   Claude to fix. Reading or editing `.env` files is blocked (`.env.example` is allowed).
2. **How the code is written** (skills in `.claude/skills/`): `tdd` — a failing test first, seen
   to fail, then the code; `ai-gateway-change` — the tool permission contract, write
   confirmations, prompt-injection rules, and which evals to update and run;
   `angular-dashboard` — the dashboard's conventions.
3. **Before a commit or PR**: `/review-security` runs the read-only `security-reviewer` subagent
   on the diff (auth and role bypass, write tools without confirmation, prompt injection,
   secrets, PII in logs, validation); `test-writer` fills missing tests without touching
   production code; then the checklist below.
4. **CI** (`.github/workflows/ci.yml`): lint, typecheck, unit tests and build for every project,
   API e2e tests against Postgres and Redpanda, and the marketplace/dashboard Cypress and
   Lighthouse jobs. Nothing merges red.
5. **AI behaviour** (`services/api/evals/`, `docs/ai-evaluation.md`): changes to prompts or AI
   tools run `npm run eval:chat` (and `eval:compare` for the multi-agent tasks) — code checks plus
   an LLM judge; any safety failure fails the run. Also runnable on demand in GitHub Actions
   (`ai-eval.yml`).
6. **Me**: I read every changed line, run the behaviour, and decide whether it merges. Agents never
   merge; a global hook blocks commits, merges and pushes to protected branches.

**Limits, stated honestly:** layers 1–3 only exist inside Claude Code. Copilot suggestions don't go
through the hooks, skills or subagents, so for those CI (4), the evals (5) and my review (6) are
the real safety net. The `.env` hook covers Claude's file tools, not shell commands. A
`security-reviewer` report is an extra pair of eyes, not a guarantee.

## Verification checklist (run before every commit)

- [ ] `npm run typecheck` passes (no `any` introduced)
- [ ] `npm run lint` passes
- [ ] `npm test` passes; new logic has tests I reviewed (not just generated)
- [ ] I read every changed line and can explain it
- [ ] No secrets, keys, or real card/PII data committed
- [ ] Input validated; authz checked on new endpoints/resolvers/RPCs
- [ ] Dependencies are necessary, reputable, and licence-compatible
- [ ] Behavior verified manually (ran it), not just "looks right"

## Security review for generated code

- Validate and type all external input (`class-validator` / GraphQL inputs / proto messages).
- Authn (JWT) + authz (roles) enforced server-side; never trust the client.
- Secrets only in env; `.env` is gitignored; `.env.example` documents required vars.
- The AI booking assistant: the model may _decide_ actions but **the server executes** them with
  the same auth/validation as any other request. The OpenAI key stays server-side.

## What I do NOT delegate

- Architecture and API contract decisions.
- Security-sensitive logic (auth, payments, data access boundaries).
- Final review and the decision to merge.

## Tooling

- **Claude Code** — multi-file implementation from spec, refactors, tests, reviews, evals.
- **GitHub Copilot** — inline completions and quick edits in the editor.
- **The repo's Claude Code setup** (`.claude/`, committed; personal `settings.local.json` is
  git-ignored):
  - Skills: `tdd`, `ai-gateway-change`, `angular-dashboard`.
  - Subagents: `security-reviewer` (read-only), `test-writer` (test files only).
  - Commands: `/review-security [base]`, `/implement <task or spec section>` (plan → my OK →
    test-first build → verify → PR with a test plan; never merges).
  - Hooks: lint + typecheck after `.ts` edits, `.env` files blocked.
- Each phase started from one scoped build prompt; what was built and **how it was verified** is
  recorded per phase in the Phase log below for traceability.

## AI Software Factory

Claude Code agents also run in GitHub Actions, on top of the local `.claude/` setup. Everything they
produce is a pull request, an issue or a comment that I review; nothing merges without me.

**Self-healing CI** (`.github/workflows/ai-ci-fix.yml`, details and setup in `docs/ai-factory.md`):

1. CI fails on a push to `master`.
2. A guard (plain shell, no AI) decides whether to act.
3. Claude reads the failed jobs' logs and classifies the failure:
   - **CODE** → a test-first fix (the `tdd` skill) on `ai/fix-ci-<sha>`, opened as a PR with the
     root cause, the fix and how it was verified;
   - **FLAKY** or **INFRA** → no code change; an issue `CI failure on <sha>: …` labelled
     `ci-failure`, with the evidence and the next step.
4. A post-check enforces the rules below, then I review and merge, or close.

**Safety rules**

- **Trusted input only:** it reacts to CI runs from pushes to `master`, never pull-request runs
  (the repository is public). Log text is treated as data, not instructions.
- **No loops:** commits from `ai/*` branches or bots are skipped, and there is one attempt per
  commit (an existing fix PR or `ci-failure` issue stops it).
- **PR or issue only:** Claude may push only `ai/fix-ci-*`; it can't push to `master`, merge, or
  change workflows. Branch protection on `master` is the server-side backstop.
- **Hard limits:** an allowed-tools list, `--max-turns 40`, a 30-minute timeout, one run per commit.
- **Least privilege:** its own AWS role (`AWS_FACTORY_ROLE_ARN`), Bedrock-only for one model,
  assumed through OIDC from the `ai-factory` environment — separate from the deploy and eval roles.
- **Enforced, not just asked:** a post-check closes the PR if it touches `.github/`, `.claude/`,
  `.env*` or the evals, or skips a test; and opens an issue if Claude stopped without a result.
- **Human merge:** I read the fix and its verification like any other PR.

**How to use it:** nothing to do — it runs when `master` goes red. To try it on an old failure:
`gh workflow run ai-ci-fix.yml -f run_id=<failed CI run id>`.

**Step 2: @claude in issues and PRs** (`claude-implement.yml`, `claude-review.yml`; details,
cost and how to turn it off in `docs/ai-factory.md`):

- **`@claude implement`** on an open issue (owner, member or collaborator) → Claude posts one
  `## 🤖 Plan` comment (understood, files, tests first, risks, out of scope) and changes nothing;
  label `ai-plan`.
- **`@claude approved`** (owner only, after a plan by `claude[bot]`) → Claude builds the latest
  plan test-first on `ai/issue-<n>-<slug>` and opens a PR with `Closes #<n>` and its verification.
  The same post-check as the CI fix (plus `CLAUDE.md`) closes it if it breaks a rule, and the issue
  is told when no PR comes out.
- **AI review** on every non-draft, same-repo PR to `master` (label `ai-review` to re-run): the
  `security-reviewer` subagent plus the rules above — data exposure, weakened auth or permissions,
  prompt injection, missing tests, token cost — as inline comments and one summary. Read-only; it
  never approves or blocks.
- Same guard-in-shell, least-privilege role and `ai-factory` environment; issue, comment and diff
  text is data, not instructions. `CLAUDE.md` holds the rules Claude follows in Actions.

## MCP server

`services/mcp` exposes TutorHub to MCP clients (Claude Desktop, Claude Code, Inspector, our own
`npm run mcp:demo`): tools, resources (help articles, my lessons), prompts, and writes confirmed by
the person through **elicitation**. Details: `docs/mcp.md`.

- **The API decides; the server is a thin bridge.** Every tool, resource and permission comes from
  the API for the caller's token (`/ai/tools`, `/help/articles`): same guard, role check, rate
  limit and `mcp_tool` usage log as the chat. No database access, no tool logic in the server.
- **No write without the person.** `bookLesson` and `cancelLesson` are listed only to clients that
  declared elicitation. A call is `prepare` (the API's checks, a summary, a single-use token bound
  to the user) → a confirm form the client shows the person → `confirm` only on "yes". The token
  never leaves the server process; the client carries only an HMAC-sealed id for it.
- **Stated limit:** elicitation proves the client showed a form, not that a human clicked it; a
  client that auto-accepts defeats it. Hence: hidden from clients that can't elicit.

## Commit & PR convention

- Commits follow Conventional Commits with a single imperative, capitalised subject ≤ 50 chars
  (enforced by commitlint); PRs note where AI assisted and what I changed/verified.
- Example PR line: _"Scaffolded resolvers with Claude from SPEC §9; rewrote the availability
  resolver to use slot-engine, added 6 timezone tests, verified DST boundaries manually."_

## Phase log

### Phase 1 — Foundation ✅

**Built (in small, reviewed commits):** an Nx + npm-workspaces monorepo with a strict shared
`tsconfig.base.json`; the ESLint (flat, `no-explicit-any: error`) / Prettier / Husky + lint-staged /
commitlint toolchain; `packages/types` (shared domain model, SPEC §8); and the flagship
`packages/slot-engine` — a zero-runtime-dependency, timezone/DST-aware `getAvailableSlots`
(buffer, lead time, breaks, overlaps, midnight crossing, injected deterministic `now`) built on the
runtime's `Intl` rather than a date library. A GitHub Actions workflow runs lint → typecheck → test
→ build on Node 22.

**Verified (not just generated):**

- `npx nx run-many -t lint typecheck test build` green across both packages; **42** slot-engine
  tests pass, including DST spring-forward (lost hour ⇒ fewer slots) and fall-back (gained hour ⇒
  more slots) with exact UTC-instant assertions I checked by hand against known CET/CEST offsets.
- Ran `npm ci` and the built ESM output as a smoke test to confirm real behaviour, not "looks right".
- **Security/deps:** `npm audit` driven to **0 vulnerabilities** by pinning patched transitive
  versions via `overrides` (`form-data`, `tmp`, and a scoped `js-yaml` for Jest's coverage tooling),
  each reviewed to confirm the override was API-compatible rather than a blind bump.

### Phase 2 — API core ✅

**Built (in six reviewed commits):** `services/api`, a NestJS 11 **ESM** service over
**PostgreSQL + Prisma 7**. A Prisma schema modelling SPEC §8 (with a seed of 3 tutors, subjects
and a student); a global `PrismaModule` using the Prisma 7 **driver-adapter** pattern; REST CRUD
for tutors/subjects/bookings with `class-validator` DTOs and **Swagger** at `/docs`; and a shared
`BookingService` whose status **state machine** is the single source of truth (reused by GraphQL/
gRPC later). Domain errors map to HTTP via a global filter (404/409/400).

**Verified (not just generated):**

- Exhaustive unit tests for the status machine (all 25 from→to pairs) run **without a database**;
  **9 supertest e2e tests** exercise the real REST API against Postgres (create → confirm →
  complete, plus 409/404/400 paths).
- CI gained a **Postgres service container** + `prisma migrate deploy` so endpoints are verified on
  every push; the unit suite stays DB-free.
- Manually drove the booking lifecycle over HTTP and read Swagger to confirm behaviour.
- **Adapting to Prisma 7** (a new major) was done against current docs, not memory: the datasource
  URL moved to `prisma.config.ts` and runtime connects via `@prisma/adapter-pg`.
- `npm audit` kept at **0 vulnerabilities** (added `multer` and `@hono/node-server` overrides for
  NestJS/Prisma-CLI transitive advisories).

### Phase 3 — GraphQL + gRPC ✅

**Built (in six reviewed commits):** a code-first **Apollo GraphQL** API
(`autoSchemaFile` → committed `docs/schema.graphql`) with object/input types, enums, pagination,
nested resolvers, a built-in `DateTime` scalar, and an `availability` query that calls
`tutorhub-slot-engine`; **minimal JWT auth** (dev-login + GraphQL guard + `@CurrentUser`) for
`me`/`myBookings`/mutations; **typed GraphQL errors** (`NOT_FOUND` / `BAD_USER_INPUT`) via a
context-aware exception filter; and a **gRPC** microservice from `proto/booking.proto`
(`tutorhub.v1`) reusing `BookingService`, with `Timestamp`↔`Date` mapping, gRPC status codes, and a
server-streaming `WatchBookings` backed by an in-process RxJS event bus. All three protocols share
one service layer. Full reference in `docs/API.md`.

**Verified (not just generated):**

- **21 e2e tests** across two suites: REST + GraphQL (auth, availability, mutations, the
  cross-transport book→complete→review flow) and a real **gRPC client** suite (unary calls, the
  `NOT_FOUND` / `FAILED_PRECONDITION` mappings, and a live `WatchBookings` stream assertion).
- A test caught a real behaviour I'd have missed: availability for a _past_ date returns `[]`
  (the engine filters slots before `now`) — so the test queries a computed future Monday instead.
- Adopted current library facts over memory: `graphql` pinned to **16** (Apollo/Nest don't support
  17 yet), and Express 5 needs the `@as-integrations/express5` Apollo integration.
- `npm audit` kept at **0 vulnerabilities** (added a `ws` override for a GraphQL-subscriptions
  transitive advisory).

### Phase 4 — Dashboard SPA ✅

**Built (in seven reviewed commits):** a Socket.IO **gateway** on the API (fed by the Phase 3 RxJS
`BookingEvents` bus, fanning changes out to per-tutor rooms); and `apps/dashboard`, a React 19 +
Redux Toolkit SPA on a **hand-written Webpack 5** build (TS via ts-loader, SVGR, CSS extraction,
code-splitting, env injection, bundle analyzer). Data flows through **RTK Query** over REST; the SPA
has a week **availability calendar** (set working hours, see bookings in the tutor's timezone),
**booking management** (legal status transitions only), and **live updates** via a Socket.IO hook
that invalidates the booking cache.

**Verified (not just generated):**

- Drove the whole UI **in a real browser** (Preview tool): the dropdown loads tutors, the calendar
  shades working hours and shows a booking chip, saving Saturday **persisted to the DB** and the grid
  refetched, and an **external** API status change pushed to the dashboard **live** (~300ms, no
  interaction) and recoloured the chip — proving the Socket.IO path end-to-end.
- Added a **gateway e2e** (real socket.io-client receives `bookingChanged`) and **dashboard Jest/RTL
  tests** (reducer, calendar helpers, a `WeekCalendar` render); whole-workspace `nx test` green.
- **Build-tooling judgement:** Babel 8's `preset-typescript` mis-parsed generic call expressions, so
  I switched the Webpack TS transform to `ts-loader` (type-checking stays a separate `tsc` target).
- `npm audit` kept at **0 vulnerabilities** (dev-server-only `http-proxy-middleware` / `uuid`
  overrides, each checked for API compatibility — e.g. confirming `uuid@11` keeps a CJS export).

### Phase 5 — Marketplace ✅

**Built (in eight reviewed commits):** `packages/ui`, a focused, **RTL-safe** (CSS logical
properties only) and **GPU-only-animated** (`transform`/`opacity` + `will-change`) React primitive
set documented in **Storybook** (LTR/RTL + light/dark toolbar); and `apps/marketplace`, a
**Next.js 16** App Router SSR storefront. It has a dependency-free **i18n** layer with
locale-prefixed routes (`/en`, `/ar`) and `Accept-Language` negotiation in `proxy.ts`; Arabic renders
fully mirrored. Pages are React Server Components fetching from the GraphQL API through a tiny typed
`fetch` client: a **discover** grid (URL-driven search + level filters), a **profile** page (detail +
availability shown in the tutor's timezone), and a **booking flow** whose slots open a GPU-animated
booking sheet and confirm via a **Server Action** (dev-login + `bookLesson`, token kept server-side).
Plus a hand-written **PWA** (manifest, service worker, zero-dep PNG icon generator), a **Cypress**
search→book E2E, and a **Lighthouse CI** budget.

**Verified (not just generated):**

- Drove every page **in a real browser** (Preview tool) in both locales: discover search filtered
  the grid live (URL + count updated), the profile showed slots converted into the tutor's timezone,
  and a booking went end-to-end — a `PENDING` row persisted and availability dropped **8 → 7** as the
  slot-engine excluded the booked time. Arabic mirrored correctly throughout.
- **Cypress** search→book passes headlessly; **Lighthouse** (desktop, prod build) clears the budget:
  performance **0.96/1.0**, accessibility **0.95**, best-practices/SEO **1.0**.
- Caught a real **API bug** the storefront was first to hit: the `tutors` resolver forwarded GraphQL
  `null` filter variables into Prisma and crashed; fixed `findPage` to guard `!= null` and use a
  case-insensitive `contains` search, with an e2e regression test (api e2e **22 → 23**).
- Adopted current library facts: **Next.js 16** (not the spec-era 15) with its `proxy.ts` convention
  (migrated off deprecated `middleware.ts` per the official codemod docs); consumed the workspace
  packages' built `dist` because Next's bundler can't resolve their NodeNext `.js` specifiers.
- `npm audit` kept at **0 vulnerabilities** — a Next-bundled `postcss < 8.5.10` (XSS advisory) was
  pinned via a same-minor root override (clean reinstall to apply).

### Phase 6 — AI + monitoring ✅

**Built (in three reviewed commits):** **monitoring** for the API — a hand-written Prometheus layer
(`/metrics` via `prom-client`: default process metrics + an `http_requests_total` counter and
`http_request_duration_seconds` histogram fed by a global request middleware that also emits
structured JSON access logs), a DB-checked readiness probe (`/ready`) beside the existing liveness
`/health`, and a self-contained `/status` page that polls both. And the **OpenAI booking assistant**
(SPEC §12B): `POST /assistant/chat` runs an OpenAI function-calling loop where the model chooses
among `searchTutors` / `getAvailability` / `bookLesson` and **the server executes** each through the
existing service layer (same validation as any other request). The OpenAI key stays server-side; the
endpoint returns `503` when unconfigured.

**Verified (not just generated):**

- **Live, with a real key:** one chat ("find a maths tutor and book Monday") drove the model through
  all three tools in order and persisted a real `PENDING` booking (Ben Carter / Mathematics) — proving
  the model decides and the server executes.
- **Mocked in CI:** the assistant e2e overrides the OpenAI seam with a scripted client (no key, no
  network) and asserts the tool-call → server-execution → booking path, plus the `503`-when-unconfigured
  case; a `ToolDispatcher` unit test covers arg parsing and error mapping. Monitoring has unit
  (`normalizeRoute`) + e2e (`/ready`, `/metrics`, `/status`) coverage. API e2e **23 → 28**.
- **Security-reviewed the generated AI code by hand:** the model never executes anything itself — it
  only returns tool names + JSON args, which the dispatcher validates and routes to typed services;
  booking is scoped to a resolved student id; the key is read from env and never logged or returned.
- A dedicated `marketplace-e2e` CI job runs Cypress + Lighthouse; the main job's `nx run-many` builds
  and tests every project including the new modules. `npm audit` stayed at **0 vulnerabilities**.

### Phase 7 — Bonus ✅

**Built (in five reviewed commits):** the cross-stack bonus surface. `packages/api-client` — a small,
isomorphic typed client (GraphQL reads + booking, REST dev-login) reusing `@ermulaku/types`;
`apps/mobile` — an **Expo / React Native** student app (SDK 56) that lists tutors, shows availability
in the tutor's timezone, and books a lesson through `api-client`; `services/notifications` — an
**Elixir / Phoenix** service (the one non-TS service) that turns booking events into lesson reminders
via a `GenServer` store + a periodic scheduler, delivery mocked; and **`tutorhub-slot-engine`
published to npm** (metadata, `prepublishOnly`, LICENSE, badges).

**Verified (not just generated):**

- **`slot-engine` is live on npm** (`tutorhub-slot-engine@0.1.0`), verified with `npm publish
--dry-run` before the real publish (run by the maintainer; publishing is an irreversible public act).
- **The mobile app books a lesson** — driven in a real browser via the Expo **web** export: tapped a
  tutor → real availability in their timezone → tapped a slot → confirmation, and the booking
  **persisted** (verified in Postgres). Also `expo export` proves the monorepo bundles through Metro.
- **The notifications service** has **7 ExUnit tests** (scheduling one hour out, idempotent delivery,
  the webhook) and a live `POST /api/bookings → 202` check; CI gained an Elixir job (setup-beam,
  `mix format --check`, compile `--warnings-as-errors`, `mix test`).
- `api-client` is unit-tested against a mocked `fetch`. Whole-workspace `nx run-many` stayed green and
  `npm audit` at **0 vulnerabilities** throughout.
- **Adapted to the environment honestly:** Elixir/Erlang weren't installed, so I installed the
  toolchain to actually compile and test the service rather than ship it unverified.

### Phase 8 — Tutor dashboard ✅

Recreating the `design_handoff_tutor_dashboard` handoff as the real tutor-facing app in
`apps/dashboard`: 11 modules + onboarding, full real backend, tutor auth, and the
`@ermulaku/ui` design system (light/dark + Teal/Indigo/Plum accents). Built in scoped sub-phases.

**8.0 Foundation ✅** — **Built:** tutor authentication folded into the (previously
student-only) JWT via a backward-compatible `kind` claim — `AuthService.sign(sub, kind)`, a
strict `TutorAuthGuard` + `@CurrentTutor` writing to `req.tutor` (never `req.user`), tutor
`email`/`passwordHash` columns (nullable migration), `tutorSignin`/`tutorDevLogin`
(GraphQL + REST), `meTutor`, and a seeded persona tutor ("Lena Hartmann"). The student
`JwtAuthGuard` stays permissive (legacy/marketplace/mobile tokens unaffected) but rejects
tutor tokens. Frontend: adopted `@ermulaku/ui` tokens in the dashboard via additive
unprefixed aliases + `[data-accent]` Teal/Indigo/Plum palettes (overriding the `--th-primary`
ramp so the primitives follow the accent; marketplace never sets `data-accent`, so it's
unaffected); a React-Router shell (Sidebar/Topbar), theme/accent/online/auth Redux state
(OS-default theme, `localStorage`-persisted), an auth-aware RTK Query base query that speaks
both REST and GraphQL and clears the session on 401, a tutor `LoginScreen`, and stubbed
routes for all 11 modules.

**Verified (not just generated):** drove the whole flow **in a real browser** (Preview tool)
— signed in as the seed tutor, the shell rendered with the tutor's name resolved via
`meTutor`, the theme toggle flipped light/dark, the accent switcher recoloured both the
dashboard and the UI primitives (button/avatar) to plum, navigation changed routes, and
theme/accent/session **persisted across reload**. **6 tutor-auth e2e tests** assert
dev-login/signin, `meTutor`, and the cross-token rejection both ways; the existing
student-auth suite stays green. Whole-workspace `nx run-many -t lint typecheck test build`
green across 8 projects; `npm audit` **0 vulnerabilities**.

**8.1 Dashboard + Calendar + Lessons ✅** — **Built:** the first three tutor-scoped modules.
Backend: tutor wrappers on the shared `BookingService` (`acceptForTutor`/`declineForTutor`/
`completeForTutor`, each asserting `booking.tutorId === tutorId` before going through the same
state machine + `BookingEvents`), a `TutorDashboardModule` with `dashboardSummary` (KPI
aggregates), `todaySchedule`, and `tutorBookings(status?, from?, to?)`, plus a timezone-day
helper (`startOfDayInZone`/`startOfWeekInZone`, `Intl`-based, injectable `now`). The seed gained
the persona's roster + bookings across every status (today/upcoming/pending/past + reviews).
Frontend: real Dashboard (KPI row, today's schedule, "Up next" gradient card, quick actions),
Calendar (CSS-grid week view, events positioned by start/duration), and Lessons (Upcoming/
Pending/Past tabs with accept/decline/complete + toasts); a `ToastProvider`, `SegmentedTabs`,
`KPIStat`, `StatusPill`; and a live pending badge in the sidebar fed by `dashboardSummary`.

**Verified (not just generated):** **in a real browser** — KPIs matched the seed (3 lessons
today, $165 this week, 4.7★/3 reviews, 2 pending), accepting a request fired a toast and dropped
both the segmented-tab and sidebar badges 2→1 (mutation → DB → cache invalidation → refetch),
and an **external** accept via curl pushed through Socket.IO and cleared the pending badge/row
**with no interaction** — proving the live path end-to-end. **4 tutor-dashboard e2e tests**
(KPIs, tutor-scoped `tutorBookings`, accept transition, cross-tutor accept rejected) + a
zoned-dates unit test; whole-workspace `nx run-many` green across 8 projects, `npm audit` **0**.

**8.2 Catalog + Availability ✅** — **Built:** a `Service` model (1:1/Group/Package, per-service
price/duration/lessons) + `TimeOff` (migration), a `CatalogModule` (`myServices`,
`createService`/`updateService`/`setServiceActive`/`deleteService`, all owner-scoped), and
availability self-service on the existing `AvailabilityModule` (`myAvailability`,
`updateWorkingHours`/`updateBookingRules`/`addTimeOff`/`removeTimeOff`) — the booking-rule
columns added in 8.0 now drive real settings. Seed gained Lena's four services + a time-off
range. Frontend: a Catalog grid of service cards (type pills, live/hidden, price) with a
create-service `Modal`, and an Availability screen with per-day iOS `ToggleSwitch` + time
ranges, booking-rule inputs, and a time-off list/add — plus a reusable `ToggleSwitch`.

**Verified (not just generated):** **in a real browser** — the catalog rendered all four seeded
services with the right type pills and live/hidden state, the availability screen showed Mon–Fri
hours + the seeded "🏖 Summer break", and **Save rules** round-tripped with a toast. **3 e2e
tests** (owner-scoped `myServices`, cross-tutor delete rejected, working-hours/rules round-trip);
`nx run-many` green across 8 projects, `npm audit` **0**. (Caught a real gotcha: a dev token is
invalidated by a reseed because it regenerates the tutor id — re-login fixes it.)

**8.3 Messaging (real-time) ✅** — **Built:** `Conversation` + `Message` models + `SenderKind`
(migration), and a `MessagingModule` mirroring the booking real-time pattern exactly — a
`MessageEvents` RxJS bus and a `MessagingGateway` that fans `sendMessage` out to per-tutor and
per-conversation Socket.IO rooms (`messageReceived`). `MessagingService` gives owner-scoped
`conversations` (with preview + unread count), `messages`, `sendMessage`, `markConversationRead`,
and `unreadCount` — now feeding the dashboard's `unreadMessages` KPI/sidebar badge. Seed gained
three threads with unread student messages. Frontend: a two-pane `ChatPane` (thread list + bubble
conversation + composer) and a `use-live-messages` hook beside `use-live-bookings`.

**Verified (not just generated):** **in a real browser** — the thread list showed unread badges
(Tom 1, Mia 2) and the sidebar Messages badge read 3; opening a thread marked it read; and a
message sent from **another device** (curl) appeared **live in the open conversation with no
interaction**. **3 e2e tests** (unread count, `markRead` clears it, and a real `socket.io-client`
receiving `messageReceived`); `nx run-many` green across 8 projects, `npm audit` **0**.

**8.4 Earnings + Payouts ✅** — **Built:** a `Payout` model + `Payment` fields (`feeCents`,
denormalised `tutorId`, `payoutId`) + `Tutor.payoutMethod` (migration); an `EarningsModule` with
`earningsSummary` (available = PAID & un-paid-out net, pending = PENDING net, lifetime = all PAID
net), `earningsByMonth` (8-month buckets from booking dates), `transactions`, and `withdraw`
(sweeps available into a new `Payout`) / `setPayoutSchedule` / `setPayoutMethod`. Seed generates
~40 historical completed bookings with payments across 8 months (older ones grouped into a paid-out
payout, recent ones available, one PENDING). Frontend: a gradient `BalanceCard` with Withdraw, a
reusable `BarChart`, a payout-method card, and a transactions table with CSV export.

**Verified (not just generated):** **in a real browser** — figures matched the seed (available
$374, pending $47, lifetime $2,104), the 8-month chart rendered with the current month highlighted,
and **Withdraw swept available to $0 with a toast**. **3 e2e tests** (net summary math, 8 monthly
buckets, withdraw zeroes available while lifetime holds); `nx run-many` green across 8 projects,
`npm audit` **0**.

**8.5 Marketing ✅** — **Built:** `Promotion` + `Referral` models + `GiftCard.tutorId`
(migration); a `MarketingModule` with `marketingSummary` (active promos, total redemptions, gift
cards sold), `promotions`, `referralProgram` (created on first read), `createPromotion`, and
`endPromotion` (owner-scoped). Seed gained three promotions (Active/Scheduled/Ended), a referral
record, and gift cards sold under Lena. Frontend: a Marketing screen with stat cards, a promotions
grid (`PromoCard` with state pills + a copy-to-clipboard `CodeChip`), and gift-card + referral
cards, plus a create-promotion modal.

**Verified (not just generated):** **in a real browser** — stat cards matched the seed (1 active,
46 redemptions, $145 sold), promotions showed the right state pills, and the code chip copied with
a toast. **3 e2e tests** (create→summary counts active, cross-tutor end rejected, referral
auto-created); `nx run-many` green across 8 projects, `npm audit` **0**.

**8.6 Reviews + Analytics + Settings + Onboarding ✅** — **Built:** `Review.reply`/`repliedAt`
(migration) and four modules — **Reviews** (`reviewSummary` avg + 5★ distribution, `myReviews`
filterable all/unreplied/replied, `replyToReview`), **Analytics** (`analyticsSummary` —
lessons-this-month, new students, repeat rate, slot-capacity utilization — plus `lessonsOverTime`,
`topSubjects`, `lessonsByDayOfWeek`, `studentMix`, all aggregated in-service from completed
bookings), **Settings** (`tutorSettings`, `updateTutorProfile`, `updateTutorNotificationPrefs`),
and **Onboarding** (`publishProfile` flips `isActive`). Frontend: Reviews (summary + distribution
bars + filter tabs + inline reply), Analytics (an SVG `AreaChart`, top-subject bars, day-of-week
`BarChart`, student-mix split bar), Settings (Profile / Payout / Notifications tabs), and a 6-step
`OnboardingWizard` overlay.

**Verified (not just generated):** **in a real browser** — reviewing replied to a review (toast +
"You replied" block), analytics rendered every chart from the seed (8 lessons this month, 100%
repeat, Maths/Physics split), settings saved profile + toggled notifications, and the onboarding
wizard stepped to "You're all set, Lena!" and **published → redirected to the dashboard**. **4 new
e2e tests**; the **whole API e2e suite is green (11 suites / 54 tests)** — no regressions in
student auth or the earlier phases — and `nx run-many` passes across 8 projects with `npm audit`
**0**.

**Phase 8 outcome:** all 11 desktop modules + onboarding ship against a real, tutor-scoped backend
(tutor auth, messaging, payouts, promotions, review replies, analytics, settings) on the
`@ermulaku/ui` design system with light/dark + Teal/Indigo/Plum theming.

**8.8 New-lesson flow + notifications feed ✅** — Wired the two substantive topbar placeholders.
Backend: `BookingService.createForTutor` (a tutor books a **CONFIRMED** lesson, validating the
subject is theirs), plus `myStudents` / `mySubjects` pickers and a synthesized `tutorNotifications`
feed (pending booking requests + unread message threads + recent reviews, newest-first). Frontend:
a `NewLessonModal` (student/subject/datetime → `createLesson`) opened from the "New lesson" button
and mounted shell-wide, and a `NotificationsBell` dropdown on the topbar bell (dot when non-empty,
closes on outside click); the feed refreshes live off the booking/message Socket.IO events.

**Verified (not just generated):** **in a real browser** — the bell showed 7 items (messages,
reviews, booking requests) with type dots + relative times; the New-lesson modal booked Sofia ·
Mathematics · 15 Jul, which **persisted as CONFIRMED** (checked via the API). **4 e2e tests**
(`createLesson` confirmed, cross-tutor subject rejected, `myStudents`, booking request surfaces in
notifications); `nx run-many` green across 8 projects, `npm audit` **0**.

**8.9 Calendar Day/Week/Month + search ✅** — Finished the last two placeholders. The calendar is
now an `anchor`-date state machine with Day / Week / Month views (a `SegmentedTabs` toggle, Today

- prev/next stepping by 1 day / 1 week / 1 month): Day/Week reuse the time-grid (1 or 7 columns),
  Month is a 6-week page of day cells with subject-coloured event chips that drill into Day view. The
  topbar search submits to `/lessons?q=…`, which filters across **all** statuses by student/subject
  with a clearable results chip. Verified in-browser (Month "June 2026" with chips, Day single
  column, search → 14 Sofia lessons). `nx run-many` green across 8 projects, `npm audit` **0**. The
  whole `design_handoff_tutor_dashboard` is now implemented with no remaining cosmetic placeholders.

**8.7 Responsive + completeness pass ✅** — Made the dashboard fully responsive: a slide-in
sidebar **drawer** (hamburger + backdrop, closes on navigation) below 1024px, two-column layouts
collapsing at 900px, a phone layout at 640px (stacked KPIs, trimmed topbar, stacked chat,
horizontally-scrolling calendar/tables, panel-less onboarding). Verified in-browser at 375 / 768 / 1440. Filled the remaining design-flow gaps: **calendar week navigation** (Today / ‹ / ›),
the dashboard **setup banner** (dismissible → onboarding) and **Latest review** card. `nx run-many`
green across 8 projects, `npm audit` **0**. (Cosmetic-only controls left as placeholders by intent:
topbar search, "New lesson", the notifications bell, and the calendar Day/Month view toggle.)

### Phase 9 — AI Gateway + RAG ✅

**Built (in ten reviewed commits, from `docs/AI_GATEWAY_RAG_SPEC.md`, block by block):** a central
**AI gateway** in `services/api/src/ai-gateway/` — `PrincipalGuard` (student-or-tutor JWT, REST),
a task registry (`help_question` for both kinds, `summarize_conversation` tutor-only with
data-scoped 404s), `RateLimitService` (Redis fixed-window rate limit + check-before/add-after daily
token budget), `ModelRouterService` (Bedrock Converse + ConverseStream, retry/backoff/jitter per
model, fallback across the model chain, 503 if all fail), a **RAG help center** (12 seeded
articles, Titan V2 embeddings, S3 Vectors, an "I don't know" distance guard), `AiCacheService`
(Redis-backed, skips the model and the budget check on a hit), `AiUsageLog` (fire-and-forget,
never stores prompt/answer text) + Prometheus metrics, and SSE streaming
(`POST /ai/chat/stream`, abort-on-disconnect). Eight of the interview-practice functions
(`checkRateLimit`, the token-budget pair, `withRetry`, `runWithFallback`, `chunkText`,
`promisePool`, `cosineSimilarity`/`topK`, `LruCache`) were implemented directly rather than left
for hand-written practice, at Ermir's explicit request mid-build. A later addition
(`helpQuestionAction` in `apps/marketplace`) added a "Help center" mode toggle to the existing
booking-assistant widget, reusing its token-stays-server-side pattern.

**Verified (not just generated):**

- `npm run typecheck && npm run lint && npm test` green in `services/api` (**65** unit tests, no
  DB/Redis needed — Redis is covered by a hand-rolled in-memory fake per the spec's own rule
  against mocking libraries); `apps/marketplace` typecheck + lint green for the widget change.
- **Caught and fixed a real bug by actually running the thing, not trusting green checks:**
  `npm run rag:ingest` first failed completely silently. Cause — `tsx` (esbuild) doesn't implement
  `emitDecoratorMetadata`, so every NestJS constructor relying on bare `(x: SomeService)` for
  dependency injection silently received `undefined` at runtime, even though it typechecks, lints,
  and passes Jest (which exercises hand-built fakes, never Nest's real injector). Added explicit
  `@Inject(ClassName)` across every AI-gateway constructor; re-verified by actually booting the app
  (`tsx --import ./src/tracing.ts src/main.ts`) and confirming `AiGatewayModule`'s routes mapped.
  The same bug class turned out to be latent in the pre-existing GraphQL module too (a
  `@nestjs/graphql` schema-builder crash) — left unfixed as out of scope, but flagged; it only
  affects `tsx`-run dev/scripts, not a `tsc` production build.
- `npm run rag:ingest` run for real against live AWS (Bedrock Titan V2 + S3 Vectors): 12 articles →
  24 chunks → 24 vectors written.
- **Not yet verified:** an actual Bedrock _chat_ completion (`help_question`'s Haiku/Sonnet call,
  as opposed to the Titan embedding calls `rag:ingest` exercises) and the full browser/curl
  acceptance table in the spec (§3) — both need a session with live model access, which this one
  didn't have the full way through. `npm run rag:eval` (hit@4 + `RAG_MAX_DISTANCE` calibration) is
  built but hasn't been run live either.

### Phase 10 — Dashboard → Angular migration (done on the branch; going live is a runbook)

Migrating `apps/dashboard` (React + Redux Toolkit + RTK Query + custom Webpack) to Angular at
`apps/dashboard-ng`, one feature per sub-phase, with the React app untouched until cutover. Plan,
mappings, version check and risks: `docs/DASHBOARD_ANGULAR_MIGRATION.md`.

**10.0 Plan ✅** — **Built:** the migration doc — a React-feature → Angular route/component/
service/NgRx table, a React → Angular concept mapping, the phase order, and a risk list.
**Verified (not just generated):** read every file in `apps/dashboard` plus its deploy config;
counted the 54 RTK Query endpoints (50 GraphQL, 4 REST) and found 5 unrouted legacy components
(not to be ported). Checked versions with `npm view` rather than from memory: Angular 22.2.3 needs
TypeScript `>=6.0 <6.1` (root has 6.0.3 ✅) and Node `^22.22.3` (local 22.22.2 ⚠️, CI/Vercel fine);
NgRx 22.0.1; Karma still supported by `@angular/build` 22 but deprecated upstream; Angular 22 apps
are zoneless by default, so `fakeAsync` needs zone.js in the test polyfills only.

**10.1 Scaffold ✅** — **Built:** `apps/dashboard-ng` from the real Angular CLI (`ng new`
22.2.3: standalone, SCSS, routing, `--test-runner=karma`, zoneless, OnPush root), adapted to the
monorepo — an npm workspace (`@ermulaku/dashboard-ng`) whose `dev`/`build`/`typecheck`/`lint`/
`test` scripts Nx picks up; tsconfigs extending the strict base (plus `strictTemplates`) with
Jasmine-only test types; `API_URL` inlined via the builder's `define` (React's `DefinePlugin`
equivalent); the design tokens, `.th-*` primitives and dashboard styles ported verbatim as
global SCSS; `angular-eslint` (TS + template + a11y rules) in the root flat config; and the
`format.ts` helpers ported against `@ermulaku/types` with the first Jasmine spec.

**Verified (not just generated):** `ngc` template type-checking and the angular-eslint rules were
each proven by planting a deliberate error and watching it fail; **4 Jasmine specs pass on Karma
in headless Chrome**; the production build inlines the default URL and an env-provided one
replaces it entirely (and ships no zone.js); a headless-Chrome screenshot matches the React login
panel's styling. Node bumped to 22.23.4 (Angular 22 needs `^22.22.3`). **Supply chain:** the new
deps added 4 audit findings — fixed Angular's pinned `vite` (8.3.0 → 8.3.5, scoped override) and
the stale root `postcss` override (8.5.15 → 8.5.31); **accepted** `karma` → `chokidar@3` →
`braces`, which has no patched release (dev-only). Applying overrides required regenerating
`package-lock.json`, so **`nx run-many -t lint typecheck test build` was re-run across all 9
projects without cache — green**. ~60 audit findings that predate this branch (Next, Nx, NestJS,
Prisma, Expo, Storybook) are out of scope here and need their own fix.

**10.2 Shell, auth, routing ✅** — **Built:** NgRx `auth` and `ui` features (`createActionGroup`

- `createFeature`; ports of the two Redux slices) with **functional effects** for the side effects
  RTK had inside reducers (localStorage) and for the sign-out redirect; a functional
  `HttpInterceptorFn` (Bearer token on API calls only, `401 → clearCredentials`); a no-Apollo
  `GraphqlClient` that also clears the session on GraphQL auth errors (they arrive as HTTP 200);
  an `AuthApiService` for the pre-session calls (`SKIP_AUTH` context token, raw body so screens can
  branch on `EMAIL_NOT_VERIFIED`); `authGuard` + `onboardingGuard` (functional, return `UrlTree`s);
  the Shell / Sidebar / Topbar, theme + accent synced to `<html>` by a signal `effect()`, a
  `ToastService`; Angular Button / Card / Avatar / Icon primitives; Login, Signup and the shared
  VerifyPanel (Reactive Forms, `input()`/`output()`, content projection, `linkedSignal`); and **every
  route lazy** (`loadComponent`) with placeholder screens.

**Verified (not just generated):** the production build emits **one lazy chunk per route** (shell,
login, signup, onboarding and all 11 screens; ~96 kB initial transfer). **Drove it in a real
browser against the real API:** no session → `/login`; seed sign-in → shell with the tutor's name
(proves the interceptor's token); clicking Calendar fetched its chunk only then; dark + Plum
persisted across reload; search → `/lessons?q=Sofia`; a published tutor is bounced off
`/onboarding`; **a forged token** came back as HTTP 200 + GraphQL errors and still cleared the
session to `/login` (the reason that check lives in the GraphQL client); the mobile drawer closes
on navigation; sign-out keeps the theme; **sign-up → dev code → verify** (digits-only input,
autofocus) → an unpublished tutor reaches `/onboarding`. Unit: 4 Karma specs incl. a new
theme-effect test; external templates proven linted. `follow-redirects` (via Karma) overridden
1.16.0 → 1.16.1. Deliberately **no `guestGuard`** — React has none (doc corrected).

**10.3 API layer + Dashboard + Lessons ✅** — **Built:** the whole data layer — typed
`HttpClient` services for every GraphQL operation in `api.ts` (documents copied verbatim; the 4
REST endpoints served only the unported legacy screens), a `CacheTags` service carrying RTK
Query's tag names, `cachedQuery()` (an `rxResource` that reloads on invalidation) and
`loadOnTags()`; NgRx **`bookings`** (`@ngrx/entity` adapter, request/success/failure actions,
`switchMap` loads, `mergeMap` mutations, toasts in effects) and **`dashboard`** (me, KPI summary,
published flag — one request shared by the sidebar badges and the dashboard); a meta-reducer that
resets data on account switch; Skeleton, StarRating, StatusPill, KpiStat, a generic
SegmentedTabs and a hand-written Modal; and the **Dashboard**, **Lessons** (query params bound to
inputs) and **New-lesson** screens.

**Verified (not just generated):** ran **both apps side by side** against the same API + seed and
extracted the dashboard field by field — KPIs, today's schedule, Up next, latest review,
greeting, badges — **identical**, screenshots match. Accepting a request showed React's exact
toast, dropped the tab and sidebar badges 3 → 2, and the network showed exactly the expected
refetches (lessons + summary). Search "Sofia" → 13 rows in both apps. New lesson: pickers only
fetched on open (React's `skip`), booking **persisted as CONFIRMED** (10:00 CET → 09:00Z),
modal closed, scroll lock released; Escape closes and returns focus. **Signing out and in as
another tutor never showed the previous tutor's name or KPIs.** Lint caught a real a11y point on
the modal backdrop — kept as a mouse-only shortcut (Escape and the × button are the keyboard
path), documented inline. Recorded one honest difference: screens refetch on mount where RTK
served a fresh cache.

**10.4 Real-time ✅** — **Built:** `LiveSocketService` — socket.io-client wrapped in cold RxJS
Observables (connect + room join on every `connect`, so reconnects rejoin; teardown closes the
socket; `io()` behind an `InjectionToken` for testing); live `bookingChanged` → an NgRx
`liveChanged` action (entity patched immediately) + an effect invalidating the same tags as the
React hook; the notifications feed in the NgRx `dashboard` feature and the `NotificationsBell`
(outside-click via a document host listener); and the **Messages** screen (thread list,
conversation, composer, mark-read, `afterRenderEffect` auto-scroll, its own live subscription).

**Verified (not just generated):** **an external `curl` (same tutor, "another device") accepted a
booking while the Angular dashboard sat untouched** — a DOM watcher recorded the pill flip to
Confirmed and "Up next" appear first (straight from the socket payload via `updateOne`), then the
Pending KPI and sidebar badge drop 2 → 1 about 70 ms later (the tag-driven refetch). A message sent
by `curl` into the open thread appeared live, scrolled into view, with the thread preview updated;
opening an unread thread cleared the sidebar badge; the composer sends. The bell showed the 7-item
feed with type dots and relative times, and closes on outside click. Two Socket.IO handshakes on
/messages (shell + screen), as in React. **Not yet proven:** that leaving /messages closes its
socket (it upgrades to a WebSocket, invisible to request timing) — covered by the Phase 7
mock-socket test. TypeScript caught a real typing gap (socket.io's `any[]` listeners vs. a
`never[]` placeholder), fixed with generic listener signatures.

**10.4b Senior-review cleanup ✅** — Asked for an honest review of the Angular code so far, I listed
the gaps a senior reviewer would raise, then fixed the ones that weren't scheduled for later:
visible errors with Retry (and toasts / draft restore for failed mutations) where React failed
silently; no more state-writing `effect()`s (`linkedSignal` for derived defaults, an
`exhaustMap` stream for mark-as-read); `bookings` + `dashboard` NgRx slices moved into the lazy
shell route's providers; a shared `errorMessage()`; KPI cards from a `computed` view model.
**Verified:** **stopped the API mid-session** — the Lessons error state appeared, Retry recovered
after restart, and the console showed socket.io's reconnect backoff; then a `curl` change still
arrived live, **proving the room is rejoined after a reconnect** (claimed in 10.4, now observed).
Initial bundle 104.8 → 100.9 kB transfer. Tests and focus-trap remain for Phases 7–8.

**10.5 Forms + RxJS screens ✅** — **Built:** Availability (a typed `FormArray` of weekly hours
shared with onboarding, booking rules, time off), Catalog (service cards + a validated
new-service modal), Settings (profile with an IANA-timezone validator, payout schedule,
optimistic notification toggles with rollback, delete-account card), the 6-step **onboarding
wizard** (with the payout editor and Stripe Connect card), and the **Calendar** (Day / Week /
Month) on pure, unit-tested date helpers + an NgRx `loadRange` effect. Shared: a
`ControlValueAccessor` toggle, a `FieldError` that reacts to `control.events`, typed validators.
RxJS: `combineLatest` + `switchMap` for the calendar window, `concatMap` for ordered toggle saves,
`debounceTime` live search on /lessons.

**Verified (not just generated):** every form in a real browser against the API, with
invalid input blocked and each save checked **in the database** (then restored); a service
priced 199.99 stored as **19999 cents**; the optimistic toggle observed flipping and **rolling
back** on a forced network failure; **switchMap observed aborting 3 of 4 rapid calendar
requests**; debounce turning 6 input events into 1 navigation; onboarding run end-to-end with
fresh unpublished tutors (subject modal layered above the overlay, publish → dashboard).
**Caught in the browser, fixed:** NG0950 — a `FormControl` built in a field initializer runs its
validators immediately, before a required `input()` exists; replaced with a `computed`.
**Found two React bugs:** the month view shows **25 Oct twice** across the DST change (seen live in
React, fixed + spec'd here), and onboarding toasts never showed (toast host now at the root).
**Found a pre-existing API bug:** `addTimeOff` always 400s (`forbidNonWhitelisted` + undecorated
date fields) — reproduced with React's exact request, React hid it. 17 Karma specs (was 4), incl.
the DST regression.

**10.5b API fix (approved): `addTimeOff`** — added `@IsDate()` to `TimeOffInput.startDate/endDate`
and a server-side end-before-start rule. **Root cause of it slipping through:** 8 of 10 e2e suites
built their own `ValidationPipe` _without_ `forbidNonWhitelisted`, so tests ran looser than
production. `main.ts` and every suite now share one `createValidationPipe()`. New e2e tests (add,
remove, end-before-start) **fail without the fix and pass with it**. Running the whole API e2e
suite under the production config added **zero** failures; 6 pre-existing failures (earnings
withdraw, publish/isActive, the tutors filter, 3 assistant tests) fail identically with the old
config — they predate this branch (stale expectations / local Stripe+AWS env) and are left for a
separate fix. Verified in the browser: time off now adds and removes (React benefits too).

**10.6 Charts + Earnings, Marketing, Reviews, Analytics ✅** — **Built:** an SVG `AreaChart` (an
attribute component on the `<svg>`, geometry in one `computed`, a unique gradient id per instance)
and a flex `BarChart`; a `CodeChip`; and the last four screens — **Earnings** (balance, 8-month
chart, payout method + Stripe Connect card, transactions with CSV export), **Marketing** (stats,
promotion cards with End, a validated new-promotion modal, gift cards, referrals), **Reviews**
(rating distribution, All / Needs reply / Replied as query params, inline replies) and
**Analytics** (KPIs, area chart, top subjects, weekday bars, student mix). All are `cachedQuery`s
under React's tags (no NgRx — "fetch, show, save" screens). **Every React route now has an Angular
equivalent.**

**Verified (not just generated):** each screen **side by side with React** against the same API and
seed — Marketing, Analytics, Reviews and Earnings render identically (1 active / 46 redemptions /
$145; $374 / $47 / $2,104). Invalid promotions are blocked with inline errors (code upper-cased as
typed); a $12.50 promotion persisted as **1250 cents**, then ended; Replied/Needs-reply filtered
correctly; a reply fired exactly the 3 refetches React's tags imply (logged from `fetch`); the CSV
export produced React's format for all 20 rows; withdraw surfaced the API's "Connect payout
onboarding is not complete" (React shows nothing); no overflow at 375px; the DB was restored to its
snapshot afterwards. **Caught in the browser, fixed:** the Reviews summary stacked instead of sitting
side by side — `Card`'s `:host { display: block }` outranked the screens' classes, which had also
silently broken the Messages two-pane grid and the Catalog card layout since Phase 2/4; moved to
element selectors in `styles/_hosts.scss`. 20 Karma specs (was 17, + CSV quoting and formula
guard); initial bundle unchanged at 100.9 kB.

**10.7 Tests: Jasmine/Karma, Cypress, CI ✅** — **Built:** **124 Karma specs** (was 20): ports of
the React tests (ui slice, the account-switch cache reset, the onboarding route, and the legacy
week calendar replaced by a real month-grid spec) plus new ones for reducers and selectors, functional
effects (called directly with fakes) and **marble tests** (`TestScheduler`) proving `switchMap`
drops a stale calendar week while `mergeMap` keeps both status changes, the interceptor and
GraphQL client (`HttpTestingController`), guards (MockStore), `cachedQuery`/`CacheTags`, the socket
service (fake socket via its `InjectionToken`), and components — `fakeAsync`/`tick` for the modal
and toasts, the promotion form driven through the DOM, review replies, the notifications bell.
zone.js is loaded **for tests only** (a `build:test` configuration). **Cypress**: 10 E2E tests
against a **fixture API** (one `cy.intercept` routing each GraphQL root field to a fixture or a
stateful override; an unmocked operation fails the test), incl. a smoke test through all 11
screens. **CI**: Karma in the `verify` job (`ChromeHeadlessNoSandbox`), a new `dashboard-ng-e2e`
job (no database), failure screenshots uploaded.

**Verified (not just generated):** typecheck (app, specs and Cypress), lint and all 124 specs
green; Cypress 10/10 headless. **Tested the tests:** a script planted 8 deliberate bugs one at a
time — each failed exactly its spec; one first slipped through (a "theme survives sign-out" spec
that passed anyway because the default theme follows the OS, and this Mac is dark) and was
rewritten. Deleting one fixture proved the E2E guard: the Analytics card had rendered empty
without complaint, the guard failed the run. **Caught a trap, fixed:** with zone.js present, the
builder's generated TestBed init silently switches every test to zone change detection (the
existing `App` spec broke); a global `beforeEach` in `src/test-setup.ts` restores zoneless so tests
match the app. Also found zoneless `whenStable()` waits on a loading resource (pending task), and
`BarChart` wrote `height: NaN%` (fixed). The CI workflow parses and the no-sandbox launcher name
resolves locally; **the GitHub run itself hasn't happened yet** (nothing pushed). zone.js 0.16.3 +
Cypress 15.17.0 added with **no new audit findings**.

**10.8 Performance + parity ✅** — **Built:** budgets that fail the production build (initial,
all scripts, the post-login `shell-routes` chunk by name, component styles); Redux DevTools moved
to development builds only via `fileReplacements` (they had been shipping 15.3 kB raw to every
visitor behind a runtime `isDevMode()` switch); and the measured results + a parity checklist (one
row per React screen and shell element, with the gaps) in the migration doc. Audited: all 44
components `OnPush`, only built-in control flow, every `@for` tracked.

**Verified (not just generated):** both production builds served the same way and measured the
same way — Angular loads **97.5 kB** of JS up front vs React's **131.4 kB** (gzip), but **184.3 vs
131.4 kB in total**; Lighthouse (median of 3) 100 / 99 / 85 vs 100 / 98 / 83 (login desktop /
dashboard desktop / dashboard mobile), signed in against the real API. Budgets were proven by
tightening them (build exits 1). **Measured, then reverted, `@defer` on the charts:** it split them
out but put the deferrable-views runtime into the core chunk every page loads (+3.9 kB gzip up
front to save 1.4 kB already-lazy code). Lighthouse showed two gaps **shared with React** (same
CSS): a 0.18 mobile layout shift from the KPI skeletons and one colour-contrast failure per page —
listed with fixes, not changed here. Whole-workspace `nx run-many` green, 124 Karma specs, Cypress
10/10.

**10.8b Layout shift + contrast (both apps' gaps, fixed in Angular) ✅** — **Built:** the setup
banner no longer flashes for published tutors (`published` is `null` until known — React used
`false`); KPI skeletons sized from an exported `KPI_CARD_HEIGHT`, with the card's line boxes
fixed so its height doesn't depend on the font; `--faint` raised to AA in both themes; a
theme-independent `--on-white-primary` for the four white-on-gradient controls (which also fixes
the vanishing "Withdraw now" hover label). All deviations from the React CSS sit in
`styles/_overrides.scss`.

**Verified (not just generated):** the first diagnosis was wrong — the trace's `LayoutShift` rects
showed the KPI row _moving up_ 155 px (the banner vanishing), not the skeletons growing; both were
fixed. With the API slowed 800 ms to make the shift reproducible, CLS went **0.188 (React, every
run) → 0.003 (Angular)**; mobile dashboard performance 85 → **93**; dark-theme accessibility
**100** on login and the mobile dashboard. Contrast checked in the browser for both themes × all
three accents (5.0–7.4:1) and the hover state with a real hover. Three new specs, each
mutation-tested (removing the line-box fix, reverting the banner condition, or the 120 px
skeleton each fail exactly one spec); found and fixed a `MockStore.overrideSelector` leak between
specs (`resetSelectors()`). New light-theme runs surfaced **brand-colour** findings in both apps
(teal 3.95:1, success-green pill 2.82:1, 16 px accent swatches) — listed as a design decision, not
changed.

**10.9 Cutover prepared ✅** — **Built:** `apps/dashboard-ng/vercel.json` and the deploy workflow
pointed at the Angular app; tag `dashboard-react-final` on `master` (what production runs);
`apps/dashboard` removed in its own commit (86 files, its toolchain pruned from the lockfile);
the dashboard keeps port 3100 locally so no other app's defaults change; a step-by-step cutover
and rollback runbook (migration doc §9) and CV bullets + interview Q&A
(`docs/DASHBOARD_ANGULAR_INTERVIEW.md`).

**Verified (not just generated):** preparing the deploy surfaced three **release blockers** the
branch had carried since the Angular dependencies were added, each reproduced before it was
fixed — (1) `npm ci` failed on **Linux** (CI, the API image, Vercel) while passing on macOS: an
optional peer wanted `chokidar@5` where the macOS-written lockfile hoisted 4; re-resolved on Linux,
nothing else changed version, `npm ci --dry-run` used as the regression check (old lockfile fails,
new passes); (2) the API Dockerfile lacked the `dashboard-ng` manifest; (3) Nx replayed a cached
bundle with a stale `API_URL` (`API_URL` is now a build input — A, B, A proved). The Vercel install

- build ran from `vercel.json` in a Linux container (green on Node 22.23.4, refused on 22.22.1 —
  Angular 22 needs ≥ 22.22.3, hence a preview-build step in the runbook); CI, Vercel and both API
  image installs pass on the final tree. Removing the React app exposed a phantom dependency
  (`packages/ui` relied on its `@testing-library/dom`), now declared. Whole-workspace `nx run-many`
  green on 8 projects, 128 Karma specs. **Not re-run:** Cypress locally (its binary was cleared with
  the disk cleanup; app code unchanged since the last 10/10) — the PR's CI job runs it. **Not done by
  me:** pushing, the Vercel Root Directory change, the merge — those are the runbook's steps.

### Phase 11 — Booking correctness & backend depth ✅

Made the booking backend correct under concurrency, retries and partial failure, then added
events, scale and release practices, from `docs/FRESHA_DEPTH_SPEC.md`, block by block. Every
fix started from a **real bug found in this code**, was proven with a test against **real
Postgres** (a mock can't show a race), and the test was checked to **fail on the old code**.

**Built:**

- **Race-safe state changes.** A status change only applies if the row still has the status
  that was read (`updateMany where { id, status }`); reschedules use an optimistic `version`
  lock. Lost races map to `409 CONFLICT` across REST, GraphQL and gRPC. Also fixed: a decline
  arriving just after an accept used to cancel the confirmed lesson.
- **Double booking impossible in the database.** Partial `EXCLUDE USING gist` constraints on
  `(tutorId, tsrange)` and `(studentId, tsrange)` for active bookings (`'[)'`, so back-to-back
  slots are allowed), mapped to `SLOT_UNAVAILABLE`. Per-tutor/student advisory locks keep a burst
  of clashing inserts orderly instead of deadlocking.
- **Idempotency and partial failures.**
  - `Idempotency-Key` on REST, GraphQL and gRPC: the key, the booking and the stored response
    commit in one transaction, so a parallel retry waits and replays.
  - Stripe webhook as an idempotent consumer: the event id and both state changes commit in one
    transaction.
  - Gift-card redeem as a compare-and-set.
  - Stripe calls with a booking-derived idempotency key, a 10 s timeout and retries only on
    network/5xx errors.
- **Transactional outbox + Kafka.** Every booking write records an event in the same
  transaction; a relay publishes it to Redpanda/Kafka with `FOR UPDATE SKIP LOCKED` (one relay
  per instance is safe), keyed by booking id. Consumers:
  - a Node notifications consumer, deduped by a `ProcessedEvent` row in the same transaction,
    with a DLQ after 5 tries;
  - the **Elixir** notifications service, now a Broadway/`broadway_kafka` pipeline deduped by
    booking version, with tombstones so out-of-order events can't resurrect a cancelled reminder.
- **GraphQL for other teams.** Request-scoped DataLoaders (N+1 → one query per field), keyset
  cursor connections (`myBookingsConnection`, `tutorBookingsConnection`), `bookLessonV2` returning
  `BookingBooked | SlotUnavailable { nextFreeSlots }`, a query depth limit, and deprecation
  instead of removal.
- **Postgres at scale.** A 2,045,000-booking load database (`generate_series`), `EXPLAIN
(ANALYZE, BUFFERS)` before/after (`docs/QUERY_PERFORMANCE.md`), an index swap with `CREATE
INDEX CONCURRENTLY`, a zero-downtime column add (expand → batched resumable backfill → `CHECK …
NOT VALID`/`VALIDATE`/`SET NOT NULL`), `lock_timeout` on DDL, and connection-pool math
  (`docs/operations.md`).
- **Discover page fix.** It loaded every tutor and every rating into Node to sort them, which
  crashed at 200k tutors. Rating aggregates now live on the tutor, kept current by an atomic
  relative `UPDATE` in the review transaction, and the page is filtered, sorted and paged in SQL.
- **Feature flags + release metrics.** Percentage rollout with stable `sha256(flag:subject)`
  buckets, an allow-list, a 30 s cache and a CLI; a kill switch for the Kafka relay;
  `bookings_created_total`, `booking_conflicts_total` and `booking_create_duration_seconds`; a
  rollout playbook with the rollback rule decided in advance.

**Verified (not just generated):**

- **Races shown on the old code, fixed on the new:**
  - 10 parallel accept/decline on one booking → all 10 "succeeded" before, exactly 1 after.
  - 20 parallel bookings of one slot → 20/20 saved with the constraint dropped, 1 + 19
    `SLOT_UNAVAILABLE` with it.
  - 5 parallel redeems of one gift card → wallet credited 5× before, 1× after.
  - Two relays without `SKIP LOCKED` → duplicate Kafka messages; with it, each event exactly
    once.
  - DataLoader: 50 bookings → 3 lookups (50 per field with batching switched off).
- **Found by running it, not by reading it** (each recorded with the fix):
  - **Deadlocks:** EXCLUDE constraints deadlock under a burst of clashing inserts (`40P01`);
    retrying timed out at 30 s, advisory locks brought it to 1.6 s.
  - **Prisma error shape:** Prisma 7's pg adapter reports `23P01` as a `DriverAdapterError` with
    the code only in `cause`.
  - **Stripe retries:** the Node SDK already retries twice (up to 9 requests once layered).
  - **My own replay bug:** an idempotency replay could have charged for a cancelled booking.
  - **jsonb key order:** made replays not byte-identical.
  - **Elixir config:** a broker-format bug that unit tests missed.
  - **Prisma migrations:** `migrate dev` wraps a migration file in a transaction (no
    `CONCURRENTLY`), `migrate deploy` doesn't, and a failed deploy is half-applied (`P3018`).
- **Measured on 2,045,000 rows, with a second process writing every 50 ms:**
  - OFFSET page 1,000: **21 ms vs 0.032 ms** keyset.
  - Analytics: **10.7 → 0.53 ms**.
  - Availability: **322 → 32 rows**.
  - `CREATE INDEX CONCURRENTLY` + 2M-row backfill never blocked writes for long (worst 141 ms and
    514 ms).
  - Safe `NOT NULL`: **2 ms**; the naive one **blocked a write for 1,968 ms**.
  - `lock_timeout` cancelled a queued `ALTER` after 3 s instead of freezing the table.
- **Live end-to-end run:** compiled API + Redpanda + Elixir. A REST booking was confirmed → both
  outbox rows were published → the Node consumer wrote the student's notification → Elixir
  scheduled the reminder → both consumer groups were at lag 0.
- **Honest correction:** I first blamed flaky e2e runs on CPU contention and capped Jest workers.
  The real cause was the discover-page bug (a 200k-tutor dev DB). After the fix, full-parallel
  runs were clean and the cap was removed. The API e2e suite went from 59 s to 3.7 s.
- **Test counts:**
  - API unit 105 → **125**.
  - API e2e 67 → **106**: 104 pass. The 2 remaining failures (Stripe Connect payout, publish
    profile) predate this branch.
  - Elixir 7 → **11**.
  - CI gained a Redpanda broker for the Kafka tests.
- **Supply chain:** only the two new dependencies the spec allowed (`kafkajs`, `dataloader`, no
  transitive dependencies), plus `broadway_kafka` for Elixir. `npm audit` count unchanged by this
  branch.

### Phase 12 — Micro frontends (Native Federation) ✅

Turned the Angular dashboard into a **Native Federation** host and moved its Reviews page into a
separately built and deployed remote, from `docs/NATIVE_FEDERATION_SPEC.md`, one commit per phase.
How it works, trade-offs and numbers: `docs/MICRO_FRONTENDS.md`.

**Built:**

- `packages/dashboard-kit`: auth store + interceptor, `GraphqlClient`, `CacheTags`, UI
  primitives and `ToastService`, shared as **one singleton** across shell and remote. Kept as source
  behind a tsconfig path, with an `API_BASE_URL` token instead of the app's `define`.
- **The shell as a dynamic host** (`@angular-architects/native-federation` 22.2.4, checked against
  the package's own schematic source and the v4 docs, not memory).
- **`apps/dashboard-reviews`**, exposing `./routes`.
- **A fallback with Retry** inside the layout when the remote can't load.
- A second Vercel project + deploy workflow, and a production manifest written from
  `REVIEWS_REMOTE_URL` after the build.

**Verified (not just generated):**

- **Real browser, real API:** `/reviews` came from :3101 (only `remoteEntry.json` + `routes.js`
  — Angular/NgRx/kit not refetched); a reply showed the **shell's** toast (one `ToastService`) and
  fired exactly the refetches its tags imply; live Socket.IO updates still arrived. A style
  fingerprint of all 77 elements matched the pre-change build exactly.
- **Each failure mode reproduced, not assumed:**
  - Remote down at start-up → fallback, then Retry recovered **in place**.
  - Remote down after start-up → es-module-shims caches the failed module fetch for the page's
    life (no public API), so Retry falls back to a page reload.
  - Manifest 404 → `initFederation()` rejects _before_ writing the import map, leaving the shell
    itself blank; fixed by restarting federation with no remotes. The generated `main.ts`'s
    "catch and bootstrap anyway" did not cover this.
- **Caught by running it:** a production build while `ng serve` ran swapped production Angular in
  under the dev app (`ngDevMode is not defined`) — the dev builder serves the shared bundles from
  `dist/`; dev servers now write to `dist/<app>-dev`.
- **Independent deploy:** rebuilt only the remote with a changed label; the shell's output
  checksum was identical and a reload showed the new text.
- **Tests:** Karma 128 → **135** (130 shell incl. the kit, 5 remote; the 7 new federation specs
  each mutation-tested); Cypress 10 → **12** (remote load; remote `remoteEntry.json` 404 →
  fallback while other pages work). Linux `npm ci --dry-run` passes for the full and both Vercel
  installs.
- **Measured honestly — a regression:**
  - JS loaded for `/login` went from 115 to **299 kB gzip**, because shared packages can't be
    tree-shaken.
  - Mobile Lighthouse on `/login` went from 97 to **81** (LCP 2.3 → 4.4 s).
  - Angular budgets were **tightened**, not raised (they no longer see the shared bundles).
- **Changed from the spec (and why):**
  - The injected `initFederation()` result replaces the deprecated global `loadRemoteModule`.
  - `canMatch` + a same-path fallback route replaces a redirect, so the URL, title and active
    nav link stay.
  - CORS is `*`, not one origin: public, cookie-free files, and a single origin would break
    shell previews.
  - Commit 4 is `feat`, not `test` (it adds behaviour).

### Phase 13 — MCP server v2 (resources, prompts, writes with elicitation) ✅

Made the read-only MCP server complete, from a scoped plan approved before any code. How it works
and its limits: `docs/mcp.md`.

**Built:**

- **API:** `POST /ai/tools/:name/prepare` (runs a write tool's new `prepare()` checks, returns a
  summary by name and a single-use token, changes nothing) and `POST /ai/tools/confirm`, reusing the
  chat's confirmation tokens; tokens now carry their origin, so chat and MCP can't confirm each
  other's. `GET /ai/tools` lists writes as `kind: write`; `GET /help/articles` lists the articles.
- **MCP server:** resources (`tutorhub://help/{articleId}`, `tutorhub://me/lessons`), three prompts,
  and `bookLesson`/`cancelLesson` behind elicitation, written once with the SDK's multi-round-trip
  `inputRequired` and served to both protocol eras through `serveStdio`.
- **Our own client:** `npm run mcp:demo`, over real stdio, answering confirmations in the terminal.

**Verified (not just generated):**

- **Read the installed SDK (2.4.0), not memory:** on the 2026-07-28 spec `elicitInput` is
  deprecated and throws; elicitation is `input_required` + an attacker-controlled `requestState`.
  A throwaway spike proved, before any code, how capabilities arrive in each era and that the SDK's
  legacy shim serves older clients from the same handler.
- **Tests:** **321** API unit tests (prepare checks, prepare/confirm, origin, help list) and the
  write flow in the API e2e suite on real Postgres + Redis (16 tests there); **58** MCP tests, every
  write scenario against both eras. **Tested the tests:** six mutants of the safety rules (writes listed
  to any client, an argument token used, no state check, state not bound to the tool, decline as
  yes, no capability check on a call) — one survived at first (decline as yes), a test was added,
  then all six failed.
- **Live, against the local API over real stdio:** negotiated 2026-07-28; as a student, booked a
  lesson through `bookLesson` (summary with names, answered `y`), then `cancelLesson` answered `n`
  and with closed input (row unchanged, `PENDING|0`), then `y` (`CANCELLED|1`), then again (refused
  by the check, no form); as a tutor, one tool and no lessons resource. The test booking was then
  deleted.
- **Security review** (`security-reviewer` on the diff): no critical or high findings; three fixed,
  each test-first. **Medium:** "single use" was peek-then-delete without checking the delete, so two
  confirms at the same moment could both run the tool (only DB constraints stopped the second) —
  now only the request whose Redis `DEL` removed the token runs it, in both the MCP and the chat
  confirm; a real-Redis e2e test fails on the old code. **Low:** tutor-controlled names are put on
  one line and capped in the confirmation text; only our own domain errors reach the model, not a
  raw database error.
- **Caught by running it:** piped answers (`echo y | …`) crashed the demo with "readline was
  closed" (stdin ended before the question). Answers are now queued, and end of input declines.
- **Not done:** remote HTTP transport and OAuth (a later step); whether a given Claude Desktop
  version declares elicitation is not tested here (without it, only read tools appear).

---

_This workflow is the point, not a footnote: ship faster with AI, and take senior accountability
for quality and security._
