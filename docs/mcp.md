# TutorHub MCP server

`services/mcp` lets AI apps such as Claude Desktop, Claude Code or MCP Inspector use TutorHub:
search the help center, find tutors, check availability, read your lessons, and book or cancel a
lesson — with exactly the same permissions as the TutorHub chat, and **no write without your
confirmation**.

## What MCP is

The **Model Context Protocol (MCP)** is a standard way for an AI app (the _client_) to use what
someone else provides (a _server_):

- **Tools** the model can call (`tools/list`, `tools/call`).
- **Resources**: read-only context the app can attach for the model (`resources/read`).
- **Prompts**: ready-made requests the person picks from a menu (`prompts/get`).
- **Elicitation**: the server asks the app to show the _person_ a form and send back their answer.

Here the client and server talk over **stdio**: the client starts the server as a child process
and they exchange JSON messages over its standard input and output.

## What it offers

| Capability   | What                                                                                                                                             | Who                                                                                    | From the API                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Tools: read  | `search_help_articles`, `searchTutors`, `getAvailability`, `listMyLessons` (`readOnlyHint`)                                                      | Students all four; tutors `search_help_articles`                                       | `GET /ai/tools`, `POST /ai/tools/:name/execute`          |
| Tools: write | `bookLesson`, `cancelLesson` (`destructiveHint`, not read-only)                                                                                  | Students, **only in clients that declare elicitation**                                 | `POST /ai/tools/:name/prepare`, `POST /ai/tools/confirm` |
| Resources    | `tutorhub://help/{articleId}` (template) and all 12 articles listed; `tutorhub://me/lessons` (your upcoming lessons, JSON)                       | Help: everyone. Lessons: listed only when the API gives you `listMyLessons` (students) | `GET /help/articles[/:id]`; `listMyLessons` via execute  |
| Prompts      | `book-a-lesson` (`subject`, optional `when`), `explain-policy` (`topic`), `my-week`                                                              | Everyone (they only name tools; the tools still check)                                 | None: static text                                        |
| Elicitation  | A confirm form (one checkbox) before each write                                                                                                  | Clients that declare `elicitation` (form)                                              | —                                                        |
| Protocol     | 2025-era clients (`initialize`, e.g. today's Claude Desktop) and 2026-07-28 clients (`server/discover`), from the same handlers via `serveStdio` | —                                                                                      | —                                                        |

Not here yet: remote HTTP transport and OAuth (a later step). A token is passed in the
environment.

## Why this server is only a thin bridge

All permissions stay in **one place, the TutorHub API**. The MCP server has no database access, no
copy of any tool's logic, and no role checks:

```
MCP client ──MCP (stdio)──▶ services/mcp ──HTTPS + your JWT──▶ TutorHub API
(Claude Desktop,             (bridge)                        GET  /ai/tools
 mcp:demo, …)                                                POST /ai/tools/:name/execute   (reads)
                                                             POST /ai/tools/:name/prepare   (writes, step 1)
                                                             POST /ai/tools/confirm         (writes, step 2)
                                                             GET  /help/articles[/:id]
```

The API checks every call exactly like the chat does:

- **Who you are**: the JWT (the same `PrincipalGuard`). No token, or a bad one: `401`.
- **Your role**: a tool your role can't use is not listed, and calling it is `403`.
- **Your own data only**: `listMyLessons` returns only your lessons; `cancelLesson` only cancels
  yours (someone else's booking looks like "not found").
- **Rate limit**: the same per-minute limit as the chat (`429` with `Retry-After`), on execute,
  prepare and confirm.
- **Audit**: each call writes an `AiUsageLog` row with task `mcp_tool`, without your arguments or
  the result.
- **Writes**: `execute` never runs one (`403`); only prepare + confirm, below.

So if a rule changes in the API, the MCP server follows automatically. The only thing the server
decides is something the API can't see: **whether this client can ask you to confirm**.

## How elicitation keeps writes safe

In the TutorHub chat a write never runs straight away: the model only _proposes_ it, and **you**
confirm on a card. An MCP client is the AI itself, so if it could call `bookLesson` directly, the
model would be confirming its own action. Elicitation gives MCP the same card:

1. **Offered only where it can be confirmed.** `bookLesson` and `cancelLesson` are listed only to
   clients that declared the `elicitation` capability. A client without it doesn't see them, and
   calling one anyway returns an error before anything reaches the API.
2. **Prepare (nothing changes).** The server calls `POST /ai/tools/:name/prepare`. The API runs the
   tool's checks — your role, the rate limit, and the tool's own `prepare()`: for `cancelLesson`
   that the booking is yours and can still be cancelled; for `bookLesson` that the time is in the
   future and the tutor teaches the subject — and describes it by name:
   _"Cancel Physics with Lena Hartmann on Wed 16 Dec 2026, 15:00 UTC?"_. It returns that summary
   and a **single-use token, bound to you, valid 5 minutes** (the chat's own
   `ConfirmationService`). If a check fails, you get the reason and no one is asked.
3. **Ask the person.** The tool call returns `input_required` with a confirm form (one checkbox,
   unticked by default) showing the summary. The **client shows it to you**; the model doesn't
   answer it.
4. **Confirm only on yes.** Only "accept" with the box ticked calls `POST /ai/tools/confirm` with
   the token. Decline, cancel, or an unticked box returns _"Cancelled, nothing changed."_ An
   expired or used token returns _"This confirmation expired or was already used. Nothing
   changed; ask again to retry."_

What makes it hold:

- **The model never sees or supplies the token.** It stays in the MCP server process. A token
  put in the tool arguments is just an argument: it goes to `prepare`, never to `confirm`.
- **The round-trip state can't be forged.** Between the two steps the client only carries an
  opaque `requestState`: an id for the pending write, **HMAC-sealed** with a per-process key and
  expiring with the token (`createRequestStateCodec`). A changed state is rejected by the SDK
  before our handler runs; a valid one must name a write prepared for the **same tool**.
- **The API re-checks at confirm.** Owner and role again (a wrong owner gets `403` and the token is
  not burned), the rate limit (a `429` doesn't burn it either), then the token is deleted and the
  tool runs once: only the request whose Redis `DEL` removed it runs, so two confirms sent at the
  same moment can't both run it. Chat and MCP tokens are separate: each confirm endpoint refuses the other's.
- **The API still enforces the rules when it runs**: the booking state machine, the database
  constraint against double booking.

**The limit, stated honestly:** elicitation proves that _the MCP client_ showed a form and sent
back "yes", not that a human clicked it. A client that auto-accepts every form defeats this step.
That is the same trust you already give the app that holds your token, and it is why write tools
are hidden from clients that can't elicit at all.

### Both protocol eras

The SDK (v2, spec 2026-07-28) does elicitation as a **multi-round-trip** call: the tool returns
`input_required`, the client asks the person and calls the tool again with the answer and the
`requestState`. A 2025-era client (e.g. today's Claude Desktop) doesn't know `input_required`, so
the SDK's **legacy shim** sends it a classic `elicitation/create` request instead and re-enters
the same handler with the answer. `index.ts` uses `serveStdio`, which picks the era per connection.
The tests run every write scenario against both.

## Run it locally

You need the API running on `http://localhost:4000` with a seeded database (see the API README).

1. **Build the server** (from the repository root):

   ```bash
   npm run build --workspace @ermulaku/mcp
   ```

2. **Get a token** with dev-login (local only, no password). As a student:

   ```bash
   curl -s -X POST http://localhost:4000/auth/dev-login \
     -H 'content-type: application/json' \
     -d '{"email":"student1@lena.example.com"}'
   ```

   As a tutor, use `/auth/tutor/dev-login` with `lena@tutor.example.com`. Copy the `accessToken`.
   It is valid for **one day**; after that the server answers "TutorHub rejected the token", and you
   get a new one the same way.

3. **Start it** (it waits silently for an MCP client on stdin):

   ```bash
   TUTORHUB_API_URL=http://localhost:4000 TUTORHUB_TOKEN=<your token> \
     node services/mcp/dist/index.js
   ```

   If a variable is missing it stops with a message naming it. The token is never printed.

You normally don't start it by hand: the MCP client starts it for you with these two variables.

## Try it with our own client: `npm run mcp:demo`

`services/mcp/src/client/demo.ts` is a small MCP client built on the SDK's `Client`. It builds and
starts the server over stdio (as Claude Desktop does), negotiates the newest protocol, and:

1. lists the tools (read or write), resources and prompts;
2. reads `tutorhub://help/refunds`;
3. calls `search_help_articles` with a refund question;
4. with `--cancel <bookingId>`, calls `cancelLesson`: the confirmation form is printed in the
   terminal and **you** answer `y` or `n`. Anything but `y`, or the end of input, is a no.

```bash
# From the repository root, with the API running and a student token:
TUTORHUB_API_URL=http://localhost:4000 TUTORHUB_TOKEN=<your token> npm run mcp:demo

# Also try a write (get a booking id from listMyLessons; it really cancels on "y"):
TUTORHUB_API_URL=http://localhost:4000 TUTORHUB_TOKEN=<your token> \
  npm run mcp:demo -- --cancel <bookingId>
```

Without `--cancel` nothing is changed. The same flow runs end to end in memory in
`src/__tests__/demo.test.ts` (scripted answers, fake API).

## Test it with MCP Inspector

MCP Inspector is the official tool for trying an MCP server. From the repository root:

```bash
npx @modelcontextprotocol/inspector \
  -e TUTORHUB_API_URL=http://localhost:4000 \
  -e TUTORHUB_TOKEN=<your token> \
  node services/mcp/dist/index.js
```

It opens a web page: click **Connect**, then **Tools**, **Resources** or **Prompts**. For a quick
check without the web page, use its command-line mode (`--method resources/list`,
`--method tools/call --tool-name listMyLessons`, …):

```bash
npx @modelcontextprotocol/inspector --cli --method tools/list \
  -e TUTORHUB_API_URL=http://localhost:4000 -e TUTORHUB_TOKEN=<your token> \
  node services/mcp/dist/index.js
```

## Add it to Claude Desktop

Open Claude Desktop → Settings → Developer → **Edit Config**, and add (with your absolute path and
token):

```json
{
  "mcpServers": {
    "tutorhub": {
      "command": "node",
      "args": ["/absolute/path/to/tutorhub/services/mcp/dist/index.js"],
      "env": {
        "TUTORHUB_API_URL": "http://localhost:4000",
        "TUTORHUB_TOKEN": "<your token>"
      }
    }
  }
}
```

Restart Claude Desktop. The read tools appear in the tools menu, the help articles and your
lessons can be attached as resources, and the three prompts are in the prompt menu. The write
tools appear **only if your Claude Desktop version declares elicitation**; then booking or
cancelling shows you a confirmation form first. If it doesn't, you see only the read tools: use the
TutorHub chat to book or cancel.

## Add it to Claude Code

```bash
claude mcp add tutorhub \
  -e TUTORHUB_API_URL=http://localhost:4000 \
  -e TUTORHUB_TOKEN=<your token> \
  -- node /absolute/path/to/tutorhub/services/mcp/dist/index.js
```

Check it with `claude mcp list`, or `/mcp` inside a Claude Code session. The same rule applies:
write tools only if the client declares elicitation.

**Never commit a token.** These configs live in your own user settings, not in the repository. Use
a placeholder like `<your token>` in anything you share.

## Tests

- **API** (`services/api`): the controller unit tests and `test/ai-tools.e2e-test.ts` (real HTTP,
  JWTs, Postgres and Redis) cover listing by role, execute refusing writes, prepare changing nothing
  and refusing another student's booking or a past time, confirm running once, a wrong owner not
  burning the token, a chat token refused by the MCP confirm (and the reverse), two confirms of one
  token at the same moment (exactly one runs: Redis `DEL` decides), and the rate limit.
  The write tools' `prepare()` checks are unit-tested in `tools/__tests__/booking.tools.test.ts`.
- **MCP server** (`services/mcp`): a real SDK `Client` connected in memory through `serveStdio`, so
  both eras are served as over stdio. Write tools: accept; decline, cancel, an unticked box and a
  decline with a ticked box; an expired token; a failed check (no form shown); no elicitation (not
  listed, and calling one never reaches the API); a token in the arguments never used; the state
  carries no token, a tampered state is rejected, and a state can't confirm another tool. Plus
  resources, prompts, read tools and API errors.
- **Mutation-checked:** listing writes to every client, confirming with an argument token,
  skipping the state check, not binding the state to the tool, treating a decline as yes, and
  skipping the capability check on a call each make the tests fail.
