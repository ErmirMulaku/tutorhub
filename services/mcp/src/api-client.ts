import type { McpConfig } from './config.js';

/** One tool as GET /ai/tools describes it. */
export interface ApiTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  kind: string;
}

/** What POST /ai/tools/:name/execute returns. */
export interface ApiToolResult {
  tool: string;
  isError: boolean;
  result: unknown;
}

/** An API call that didn't succeed. `status` is 0 when the API couldn't be reached. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The only thing this package talks to: the TutorHub API's two tool
 * endpoints. It never decides who may do what — the API does.
 */
export class TutorHubApi {
  constructor(
    private readonly config: McpConfig,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  listTools(): Promise<ApiTool[]> {
    return this.request<ApiTool[]>('GET', '/ai/tools');
  }

  executeTool(name: string, args: Record<string, unknown>): Promise<ApiToolResult> {
    return this.request<ApiToolResult>('POST', `/ai/tools/${encodeURIComponent(name)}/execute`, {
      arguments: args,
    });
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.config.token}` };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.config.apiUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ApiError(0, `Can't reach the TutorHub API at ${this.config.apiUrl}.`);
    }
    const payload: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
      const retryAfter = Number(res.headers.get('retry-after'));
      throw new ApiError(
        res.status,
        messageOf(payload) ?? `HTTP ${String(res.status)}`,
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
      );
    }
    return payload as T;
  }
}

/** Nest's error body is `{ message }` (sometimes an array of messages). */
function messageOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null || !('message' in payload)) {
    return undefined;
  }
  const { message } = payload;
  if (Array.isArray(message)) {
    return message.join('; ');
  }
  return typeof message === 'string' ? message : undefined;
}
