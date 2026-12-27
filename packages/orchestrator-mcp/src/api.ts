import type {
  ApprovalRequest,
  DispatchTaskRequest,
  DispatchTaskResponse,
  TaskRecord,
  WaitForTasksRequest,
  WaitForTasksResult,
} from '@agent-office/shared';

export type HttpMethod = 'GET' | 'POST' | 'PUT';

export const DEFAULT_API_TIMEOUT_MS = 15_000;

/** Standard MCP tool result returned by every orchestrator tool. */
export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status?: number; message: string; data?: unknown };

export interface ApiClient {
  request<T = unknown>(
    method: HttpMethod,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<ApiResult<T>>;
  /** `request` mapped onto the MCP `{ content, isError }` shape. */
  call(
    method: HttpMethod,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<ToolResult>;
}

const BODY_PREVIEW_CHARS = 500;

export function textResult(value: unknown, isError = false): ToolResult {
  const text =
    typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };
}

export function toToolResult<T>(
  result: ApiResult<T>,
  select: (data: T) => unknown = (data) => data,
): ToolResult {
  if (result.ok) return textResult(select(result.data) ?? null);
  const data = result.data as { message?: unknown } | null | undefined;
  // Surface the server's own message so callers need not parse the wrapped error text.
  const message = typeof data?.message === 'string' ? data.message : undefined;
  return textResult(
    result.data !== undefined
      ? {
          error: result.message,
          status: result.status,
          ...(message === undefined ? {} : { message }),
          response: result.data,
        }
      : { error: result.message, status: result.status },
    true,
  );
}

function describeFetchError(
  err: unknown,
  url: string,
  timeoutMs: number,
): string {
  if (
    err instanceof Error &&
    (err.name === 'TimeoutError' || err.name === 'AbortError')
  ) {
    return `Request to ${url} timed out after ${Math.round(timeoutMs / 1000)}s`;
  }
  const message = err instanceof Error ? err.message : String(err);
  const cause =
    err instanceof Error && err.cause instanceof Error
      ? ` (${err.cause.message})`
      : '';
  return `Agent Office server unreachable at ${url}: ${message}${cause}`;
}

export function createApiClient(
  baseUrl: string,
  options: { sessionToken?: string } = {},
): ApiClient {
  const root = baseUrl.replace(/\/+$/, '');
  const authHeaders: Record<string, string> = options.sessionToken
    ? { 'X-Agent-Office-Token': options.sessionToken }
    : {};

  async function request<T>(
    method: HttpMethod,
    path: string,
    body?: unknown,
    timeoutMs = DEFAULT_API_TIMEOUT_MS,
  ): Promise<ApiResult<T>> {
    const url = `${root}${path}`;
    let res: Response;
    let raw: string;
    try {
      res = await fetch(url, {
        method,
        headers:
          body === undefined
            ? authHeaders
            : { ...authHeaders, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      raw = await res.text();
    } catch (err) {
      return { ok: false, message: describeFetchError(err, url, timeoutMs) };
    }

    let data: unknown = null;
    if (raw.trim()) {
      try {
        data = JSON.parse(raw);
      } catch {
        return {
          ok: false,
          status: res.status,
          message: `${method} ${path} returned a non-JSON response (HTTP ${res.status})`,
          data: raw.slice(0, BODY_PREVIEW_CHARS),
        };
      }
    }

    if (!res.ok) {
      const serverMessage =
        data && typeof data === 'object' && 'message' in data
          ? String((data as { message: unknown }).message)
          : res.statusText;
      return {
        ok: false,
        status: res.status,
        message: `${method} ${path} failed with HTTP ${res.status}${serverMessage ? `: ${serverMessage}` : ''}`,
        data,
      };
    }
    return { ok: true, status: res.status, data: data as T };
  }

  return {
    request,
    call: async (method, path, body, timeoutMs) =>
      toToolResult(await request(method, path, body, timeoutMs)),
  };
}

/** Kept safely below Factory's 180 s MCP tool timeout and undici's fixed 300 s `headersTimeout`. */
export const WAIT_CHUNK_MS = 120_000;
const MIN_SERVER_WAIT_MS = 1_000;
const WAIT_REQUEST_GRACE_MS = 15_000;

/**
 * Long-polls the server barrier in chunks until every task finishes, the waiter itself
 * terminates (`timedOut: false` without `allCompleted`), or the overall deadline passes.
 */
export async function waitForTasksChunked(
  api: ApiClient,
  path: string,
  params: Omit<WaitForTasksRequest, 'timeoutMs'> & { timeoutMs: number },
  options: { chunkMs?: number; now?: () => number } = {},
): Promise<ApiResult<WaitForTasksResult>> {
  const chunkMs = Math.max(
    MIN_SERVER_WAIT_MS,
    options.chunkMs ?? WAIT_CHUNK_MS,
  );
  const now = options.now ?? Date.now;
  const deadline = now() + params.timeoutMs;

  for (;;) {
    const remaining = deadline - now();
    const isFinalChunk = remaining <= chunkMs;
    const sliceMs = Math.max(MIN_SERVER_WAIT_MS, Math.min(chunkMs, remaining));
    const result = await api.request<WaitForTasksResult>(
      'POST',
      path,
      {
        taskIds: params.taskIds,
        waiterTaskId: params.waiterTaskId,
        timeoutMs: sliceMs,
        ...(params.returnWhen ? { returnWhen: params.returnWhen } : {}),
      },
      sliceMs + WAIT_REQUEST_GRACE_MS,
    );
    if (!result.ok) return result;
    const data = result.data;
    const done = !data || data.allCompleted || !data.timedOut;
    if (done || isFinalChunk || deadline - now() <= 0) return result;
  }
}

/** Extra time for the server's own expiry timer to close an unanswered approval. */
const APPROVAL_EXPIRY_GRACE_MS = 30_000;

/**
 * Waits for a human decision in chunks below undici's 300 s `headersTimeout`. The server closes an
 * unanswered request as `expired` at its deadline, so this normally ends with a final status.
 */
export async function waitForApprovalChunked(
  api: ApiClient,
  path: string,
  timeoutMs: number,
  options: { chunkMs?: number; now?: () => number } = {},
): Promise<ApiResult<ApprovalRequest>> {
  const chunkMs = Math.max(
    MIN_SERVER_WAIT_MS,
    options.chunkMs ?? WAIT_CHUNK_MS,
  );
  const now = options.now ?? Date.now;
  const deadline = now() + timeoutMs + APPROVAL_EXPIRY_GRACE_MS;
  for (;;) {
    const sliceMs = Math.max(
      MIN_SERVER_WAIT_MS,
      Math.min(chunkMs, deadline - now()),
    );
    const result = await api.request<ApprovalRequest>(
      'POST',
      path,
      { timeoutMs: sliceMs },
      sliceMs + WAIT_REQUEST_GRACE_MS,
    );
    if (!result.ok || result.data?.status !== 'pending') return result;
    if (deadline - now() <= 0) return result;
  }
}

/**
 * Synchronous delegation built on the async dispatch + chunked barrier, so no single
 * request has to stay open longer than undici's 300 s `headersTimeout`.
 * Returns the final task record (still non-terminal if the overall budget elapsed).
 */
export async function dispatchAndWait(
  api: ApiClient,
  paths: { dispatch: string; wait: string; task: (taskId: string) => string },
  body: DispatchTaskRequest,
  params: { waiterTaskId?: string; timeoutMs: number },
  options: { chunkMs?: number; now?: () => number } = {},
): Promise<ApiResult<TaskRecord>> {
  const dispatched = await api.request<DispatchTaskResponse>(
    'POST',
    paths.dispatch,
    { ...body, async: true },
  );
  if (!dispatched.ok) return dispatched;
  const taskId = dispatched.data?.task?.id;
  if (!taskId) {
    return {
      ok: false,
      status: dispatched.status,
      message: `POST ${paths.dispatch} did not return a task id`,
      data: dispatched.data,
    };
  }

  const waited = await waitForTasksChunked(
    api,
    paths.wait,
    {
      taskIds: [taskId],
      waiterTaskId: params.waiterTaskId,
      timeoutMs: params.timeoutMs,
    },
    options,
  );
  if (!waited.ok) return waited;
  return api.request<TaskRecord>('GET', paths.task(taskId));
}
