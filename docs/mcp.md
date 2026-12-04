# TutorHub MCP server (read-only, Version 1)

`services/mcp` lets AI apps such as Claude Desktop, Claude Code or MCP Inspector use TutorHub's
tools — search the help center, find tutors, check availability, list your lessons — with exactly
the same permissions as the TutorHub chat.

## What MCP is

The **Model Context Protocol (MCP)** is a standard way for an AI app (the _client_) to discover and
call tools that someone else provides (a _server_). The client asks the server "what tools do you
have?" (`tools/list`), shows them to its model, and when the model wants one, asks the server to
run it (`tools/call`). Here the client and server talk over **stdio**: the client starts the server
as a child process and they exchange JSON messages over its standard input and output.

## Why this server is only a thin bridge

All permissions stay in **one place, the TutorHub API**. The MCP server has no database access, no
copy of any tool's logic, and no role checks. It only forwards:

```
Claude Desktop ──MCP (stdio)──▶ services/mcp ──HTTPS + your JWT──▶ TutorHub API
                                 (bridge)                        GET  /ai/tools
                                                                 POST /ai/tools/:name/execute
```

The API checks every call exactly like the chat does:

- **Who you are**: the JWT (the same `PrincipalGuard`). No token, or a bad one: `401`.
- **Your role**: a student sees `search_help_articles`, `searchTutors`, `getAvailability` and
  `listMyLessons`. A tutor sees only `search_help_articles`. Anything else: `403`.
- **Your own data only**: `listMyLessons` returns only your lessons.
- **Rate limit**: the same per-minute limit as the chat (`429` with `Retry-After`).
- **Audit**: each call writes an `AiUsageLog` row with task `mcp_tool`, without your arguments or
  the result.
- **Read-only**: write tools are never listed or run (see below).

So if a rule changes in the API, the MCP server follows automatically.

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

## Test it with MCP Inspector

MCP Inspector is the official tool for trying an MCP server. From the repository root:

```bash
npx @modelcontextprotocol/inspector \
  -e TUTORHUB_API_URL=http://localhost:4000 \
  -e TUTORHUB_TOKEN=<your token> \
  node services/mcp/dist/index.js
```

It opens a web page: click **Connect**, then **Tools → List Tools**, pick a tool, fill in its
arguments and **Run Tool**. For a quick check without the web page, use its command-line mode
(`--method tools/call --tool-name listMyLessons` runs a tool instead):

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

Restart Claude Desktop; the TutorHub tools appear in the tools menu. Each call goes to the API with
your token, so Claude can only do what you could.

## Add it to Claude Code

```bash
claude mcp add tutorhub \
  -e TUTORHUB_API_URL=http://localhost:4000 \
  -e TUTORHUB_TOKEN=<your token> \
  -- node /absolute/path/to/tutorhub/services/mcp/dist/index.js
```

Check it with `claude mcp list`, or `/mcp` inside a Claude Code session.

**Never commit a token.** These configs live in your own user settings, not in the repository. Use
a placeholder like `<your token>` in anything you share.

## Why writes are not exposed yet

`bookLesson` and `cancelLesson` change real data. In the TutorHub chat they never run straight
away: the model only _proposes_ them, and **the user** confirms by clicking the confirmation card.
That rule protects against a model that misunderstood, or was tricked by a prompt injection.

An MCP client is the AI itself, so if it could call `bookLesson` directly, the model would be
confirming its own action. So in Version 1 the API never lists or runs write tools here; calling
one returns `403` with "Write tools can't run here yet".

**Version 2** will add writes through MCP **elicitation**: the server asks the client to show the
human a confirmation ("Book Physics with Lena on Wed 16 Dec 15:00?"), and the API only runs the
write after the person confirms — the same guarantee as the chat's confirmation card.
