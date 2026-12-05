import { randomBytes, randomUUID } from 'node:crypto';
import {
  CLIENT_CAPABILITIES_META_KEY,
  Server,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { ApiError, type ApiTool, type TutorHubApi } from './api-client.js';
import { errorText } from './errors.js';
import { registerPrompts } from './prompts.js';
import { registerResources } from './resources.js';

export { errorText } from './errors.js';

export const SERVER_NAME = 'tutorhub';
export const SERVER_VERSION = '0.2.0';

export const CANCELLED_TEXT = 'Cancelled, nothing changed.';
export const EXPIRED_TEXT =
  'This confirmation expired or was already used. Nothing changed; ask again to retry.';
export const NEEDS_ELICITATION_TEXT =
  'needs an MCP client that can ask you to confirm (elicitation). Nothing changed. ' +
  'Use a client that supports elicitation, or the TutorHub chat.';

/** How long a pending confirmation lives here; the API's token lives as long. */
const CONFIRMATION_SECONDS = 5 * 60;

export interface TutorHubServerOptions {
  /** HMAC key for the round-trip state (≥ 32 bytes). Default: random per process. */
  stateKey?: Uint8Array;
}

/** What the client echoes back between rounds: only an id, HMAC-sealed. */
interface PendingState {
  id: string;
}

/** A prepared write waiting for the person's answer. The token never leaves this process. */
interface PendingWrite {
  tool: string;
  token: string;
  expiresAt: number;
}

/**
 * The client's capabilities: on a 2026-07-28 request they travel with the
 * request itself; on a 2025-era connection they were sent once, at initialize.
 */
function clientCapabilities(server: Server, ctx: ServerContext): ClientCapabilities | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const fromRequest = envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  return fromRequest ?? server.getClientCapabilities();
}

/** Form elicitation: declared as `elicitation: { form }`, or a bare `elicitation: {}` (2025 rule). */
function canAskThePerson(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation;
  return (
    elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined)
  );
}

function text(value: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: value }], isError };
}

/**
 * The MCP server: a thin bridge. Every tool, resource and permission comes
 * from the TutorHub API for this token; nothing is decided here except one
 * thing the API can't see — whether this client can ask its user to confirm.
 *
 * - Read tools forward to `POST /ai/tools/:name/execute`.
 * - Write tools are offered only to clients that declared elicitation. A call
 *   is `prepare` (API checks, summary, single-use token) → a confirm form the
 *   client shows the person → on yes only, `confirm` with that token. The
 *   model never sees or supplies the token: it stays in this process, and the
 *   client only carries an HMAC-sealed id for it between the two rounds.
 */
export function createTutorHubServer(
  api: TutorHubApi,
  options: TutorHubServerOptions = {},
): Server {
  const codec = createRequestStateCodec<PendingState>({
    key: options.stateKey ?? randomBytes(32),
    ttlSeconds: CONFIRMATION_SECONDS,
  });
  const pending = new Map<string, PendingWrite>();

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      // Rejects a tampered or expired state before any handler runs.
      requestState: { verify: (state, ctx) => codec.verify(state, ctx) },
    },
  );

  // The API's tool list for this token, refreshed on every tools/list; a call
  // that comes first fetches it once.
  let tools: Promise<ApiTool[]> | undefined;
  const loadTools = (): Promise<ApiTool[]> => {
    tools = api.listTools();
    tools.catch(() => {
      tools = undefined;
    });
    return tools;
  };
  const knownTools = (): Promise<ApiTool[]> => tools ?? loadTools();

  server.setRequestHandler('tools/list', async (_request, ctx) => {
    let available: ApiTool[];
    try {
      available = await loadTools();
    } catch (err) {
      // No tool to attach the error to here, so it becomes a JSON-RPC error
      // the client shows, e.g. "TutorHub rejected the token…".
      throw new Error(errorText(err), { cause: err });
    }
    const canAsk = canAskThePerson(clientCapabilities(server, ctx));
    return {
      tools: available
        .filter((tool) => tool.kind === 'read' || canAsk)
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: { type: 'object' as const, ...tool.inputSchema },
          annotations:
            tool.kind === 'read'
              ? { readOnlyHint: true }
              : { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
        })),
    };
  });

  const callReadTool = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> => {
    const response = await api.executeTool(name, args);
    return text(JSON.stringify(response.result, null, 2), response.isError);
  };

  const callWriteTool = async (
    name: string,
    args: Record<string, unknown>,
    ctx: ServerContext,
  ): Promise<CallToolResult | InputRequiredResult> => {
    if (!canAskThePerson(clientCapabilities(server, ctx))) {
      return text(`${name} ${NEEDS_ELICITATION_TEXT}`, true);
    }

    const state = ctx.mcpReq.requestState<PendingState>();
    if (state === undefined) {
      // Round 1: the API checks it and describes it. Nothing changes yet.
      const prepared = await api.prepareTool(name, args);
      if (prepared.isError) {
        return text(JSON.stringify(prepared.result, null, 2), true);
      }
      const now = Date.now();
      for (const [id, write] of pending) {
        if (write.expiresAt <= now) pending.delete(id);
      }
      const id = randomUUID();
      pending.set(id, {
        tool: name,
        token: prepared.token,
        expiresAt: now + prepared.expiresInSec * 1000,
      });
      return inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            mode: 'form',
            message:
              `${prepared.summary}\n\nNothing changes unless you confirm. ` +
              `This expires in ${String(Math.round(prepared.expiresInSec / 60))} minutes.`,
            requestedSchema: {
              type: 'object',
              properties: {
                confirm: {
                  type: 'boolean',
                  title: 'Yes, do this',
                  description: prepared.summary,
                  default: false,
                },
              },
              required: ['confirm'],
            },
          }),
        },
        requestState: await codec.mint({ id }),
      });
    }

    // Round 2: the person's answer. The state is HMAC-checked already; it
    // still has to name a write prepared here, for this same tool.
    const write = pending.get(state.id);
    pending.delete(state.id);
    if (write?.tool !== name) {
      return text(`This confirmation doesn't belong to ${name}. Nothing changed.`, true);
    }
    const answer = inputResponse(ctx.mcpReq.inputResponses, 'confirm');
    if (
      answer.kind !== 'elicit' ||
      answer.action !== 'accept' ||
      answer.content?.['confirm'] !== true
    ) {
      return text(CANCELLED_TEXT);
    }
    try {
      const response = await api.confirmTool(write.token);
      return text(JSON.stringify(response.result, null, 2), response.isError);
    } catch (err) {
      if (err instanceof ApiError && err.status === 400) {
        return text(EXPIRED_TEXT, true);
      }
      throw err;
    }
  };

  server.setRequestHandler('tools/call', async (request, ctx) => {
    const { name } = request.params;
    // Never forwarded as a confirmation: arguments go to execute/prepare only.
    const args = request.params.arguments ?? {};
    try {
      const tool = (await knownTools()).find((t) => t.name === name);
      // A tool the API didn't list still goes to execute, so its own 403/404 shows.
      return tool?.kind === 'write'
        ? await callWriteTool(name, args, ctx)
        : await callReadTool(name, args);
    } catch (err) {
      // Per the MCP spec, tool failures are results with isError, not crashes:
      // the model can read the message and react.
      return text(errorText(err), true);
    }
  });

  registerResources(server, api, knownTools);
  registerPrompts(server);
  return server;
}
