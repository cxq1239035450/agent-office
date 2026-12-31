import type {
  OfficeSnapshot,
  AgentMemorySnapshot,
  AgentProfile,
  ApprovalDecision,
  ApprovalPolicy,
  ApprovalRequest,
  CliProvider,
  ClosingSummaryPolicy,
  DispatchTaskRequest,
  DispatchTaskResponse,
  GoalHistoryPage,
  GoalListPage,
  EngineStates,
  FileContentPreview,
  LanAccessStatus,
  LanPairRequest,
  LanPairResponse,
  LanSessionStatus,
  LessonEntry,
  McpServerConfig,
  ProviderModelOption,
  QuickPromptPreset,
  ReviewComment,
  RoomConfig,
  RunTaskResult,
  SkillAssignment,
  TaskDetailResponse,
  DeliverySummary,
  TaskLogRecallResult,
  TaskRecord,
  TerminalSessionSummary,
  WorktreeDiffResult,
  WorktreeMergeResult,
  WorkflowRun,
  WorkflowAvailability,
  StartWorkflowRequest,
  ResumeWorkflowRequest,
} from '@agent-office/shared';

export interface ProviderHealth {
  checkedAt?: string;
  diagnostic?:
    | 'detected'
    | 'unavailable'
    | 'login_required'
    | 'timeout'
    | 'models_unverified'
    | 'incompatible'
    | 'error';
  available: boolean;
  reason?: string;
  version?: string;
  defaultModel?: string;
  models?: ProviderModelOption[];
}

export interface HealthResponse {
  ok: boolean;
  sessionToken?: string;
  providers: {
    antigravity: ProviderHealth;
    codex: ProviderHealth;
    factory?: ProviderHealth;
    claude?: ProviderHealth;
  };
}

export interface FileEntry {
  name: string;
  type: 'file' | 'dir';
  path: string;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

let clientSessionToken = '';
let pendingTokenFetch: Promise<string> | null = null;

export function setClientSessionToken(token: string | undefined): void {
  if (token?.trim()) {
    clientSessionToken = token.trim();
  }
}

/** A delayed terminal auth error must not invalidate a newer server token. */
export function forgetSessionToken(rejected: string) {
  if (clientSessionToken === rejected) clientSessionToken = '';
}

export async function ensureSessionToken(): Promise<string> {
  if (clientSessionToken) return clientSessionToken;
  if (!pendingTokenFetch) {
    pendingTokenFetch = fetch('/api/health?fast=1')
      .then(async (r) => {
        if (!r.ok) return '';
        const data = (await r.json()) as { sessionToken?: string };
        if (data.sessionToken) clientSessionToken = data.sessionToken;
        return clientSessionToken;
      })
      .catch(() => '')
      .finally(() => {
        pendingTokenFetch = null;
      });
  }
  return pendingTokenFetch;
}

class HttpResponseError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function responseErrorText(body: string, status: number) {
  try {
    const data = JSON.parse(body);
    const message: unknown = data?.message ?? data?.error;
    if (typeof message === 'string' && message.trim()) return message.trim();
    if (Array.isArray(message)) {
      const lines = message.filter(
        (line) => typeof line === 'string' && line.trim(),
      );
      if (lines.length) return lines.join('；');
    }
  } catch {
    /* Responses from older servers may be plain text. */
  }
  return body.trim() || `HTTP ${status}`;
}

async function request<T>(
  url: string,
  init?: RequestInit,
  retried = false,
  opts?: { requireToken?: boolean; skipTokenBootstrap?: boolean },
): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const isMutating =
    method === 'POST' ||
    method === 'PUT' ||
    method === 'PATCH' ||
    method === 'DELETE';
  const needsToken =
    (isMutating || opts?.requireToken) && !opts?.skipTokenBootstrap;

  const token = needsToken ? await ensureSessionToken() : clientSessionToken;
  const callerHeaders =
    init?.headers instanceof Headers || Array.isArray(init?.headers)
      ? Object.fromEntries(new Headers(init.headers).entries())
      : ((init?.headers as Record<string, string> | undefined) ?? {});
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(token ? { 'X-Agent-Office-Token': token } : {}),
    ...callerHeaders,
  };

  const res = await fetch(url, { ...init, headers });

  if (res.status === 401 && needsToken && !retried) {
    clientSessionToken = '';
    const refreshed = await ensureSessionToken();
    if (refreshed) return request<T>(url, init, true, opts);
  }
  if (!res.ok) {
    const text = await res.text();
    throw new HttpResponseError(
      res.status,
      responseErrorText(text, res.status),
    );
  }
  const json = (await res.json()) as T;
  if (
    url === '/api/health' &&
    json &&
    typeof json === 'object' &&
    'sessionToken' in json
  ) {
    setClientSessionToken((json as { sessionToken?: string }).sessionToken);
  }
  return json;
}

/**
 * Centralized typed HTTP client for all `/api/*` server endpoints.
 * UI components must call methods on `api` rather than invoking raw `fetch` directly.
 */
export const api = {
  resumeTask: (roomId: string, taskId: string) =>
    request<DispatchTaskResponse>(
      `/api/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskId)}/resume`,
      { method: 'POST' },
    ),
  dismissInterrupted: (roomId: string, taskId: string) =>
    request<TaskRecord>(
      `/api/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskId)}/dismiss`,
      { method: 'POST' },
    ),
  reviewTask: (roomId: string, taskId: string) =>
    request<TaskRecord>(
      `/api/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskId)}/review`,
      { method: 'POST' },
    ),
  /** Sends a task back to its author. With notes, they become the repair's issue list. */
  reworkTask: (roomId: string, taskId: string, comments?: ReviewComment[]) =>
    request<TaskRecord>(
      `/api/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskId)}/rework`,
      {
        method: 'POST',
        ...(comments?.length ? { body: JSON.stringify({ comments }) } : {}),
      },
    ),
  getEngines: (roomId: string, signal?: AbortSignal) =>
    request<EngineStates>(`/api/rooms/${encodeURIComponent(roomId)}/engines`, {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
        : AbortSignal.timeout(8000),
    }),
  /** Gives a task that failed because of its engine to a member on another engine. */
  reassignTask: (roomId: string, taskId: string, agentId: string) =>
    request<DispatchTaskResponse>(
      `/api/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskId)}/reassign`,
      { method: 'POST', body: JSON.stringify({ agentId }) },
    ),
  /** Asks the lead to summarize settled work that was sent to members directly. */
  summarizeTask: (roomId: string, taskId: string) =>
    request<DispatchTaskResponse>(
      `/api/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskId)}/summarize`,
      { method: 'POST' },
    ),
  getWorkflowAvailability: async (
    roomId: string,
    signal?: AbortSignal,
  ): Promise<WorkflowAvailability> => {
    try {
      const status = await request<WorkflowAvailability>(
        `/api/rooms/${encodeURIComponent(roomId)}/workflows/availability`,
        { signal },
      );
      if (typeof status?.available !== 'boolean')
        throw new Error('Invalid workflow availability');
      return status;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof HttpResponseError && error.status === 404) {
        throw new Error(
          '当前后端找不到此工作室的工作流接口，请确认工作室仍在，并重启更新后的后端服务。',
          { cause: error },
        );
      }
      throw new Error(
        '无法检查 内置工作流 运行时，请确认后端服务在线后重试。',
        { cause: error },
      );
    }
  },
  listWorkflows: (roomId: string, signal?: AbortSignal) =>
    request<WorkflowRun[]>(
      `/api/rooms/${encodeURIComponent(roomId)}/workflows`,
      { signal },
    ),
  startWorkflow: (roomId: string, body: StartWorkflowRequest) =>
    request<WorkflowRun>(`/api/rooms/${encodeURIComponent(roomId)}/workflows`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  resumeWorkflow: (
    roomId: string,
    runId: string,
    body: ResumeWorkflowRequest,
  ) =>
    request<WorkflowRun>(
      `/api/rooms/${encodeURIComponent(roomId)}/workflows/${encodeURIComponent(runId)}/resume`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  getSnapshot: (signal?: AbortSignal) =>
    request<OfficeSnapshot>('/api/snapshot', {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
        : AbortSignal.timeout(8000),
    }),
  getHealth: (force = false) =>
    request<HealthResponse>(force ? '/api/health?refresh=1' : '/api/health'),
  listRooms: (signal?: AbortSignal) =>
    request<RoomConfig[]>('/api/rooms', {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
        : AbortSignal.timeout(8000),
    }),
  initDefaultRooms: () =>
    request<RoomConfig[]>('/api/rooms/init-defaults', { method: 'POST' }),
  createStandaloneSiteStudio: (body?: {
    name?: string;
    folderPath?: string;
    previewUrl?: string;
    overwriteMemory?: boolean;
  }) =>
    request<RoomConfig>('/api/rooms/presets/standalone-site', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  broadcastToAllLeads: (body: { prompt: string; mandate?: string }) =>
    request<{
      totalRooms: number;
      dispatchedCount: number;
      results: Array<
        | {
            ok: true;
            roomId: string;
            roomName: string;
            leadId: string;
            leadName: string;
            task: TaskRecord;
          }
        | {
            ok: false;
            roomId: string;
            roomName: string;
            error: string;
          }
      >;
    }>('/api/rooms/broadcast', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getRoom: (roomId: string) => request<RoomConfig>(`/api/rooms/${roomId}`),
  createRoom: (body: {
    name: string;
    folderPath: string;
    description?: string;
    previewUrl?: string;
    quickPrompts?: QuickPromptPreset[];
    leadProvider?: CliProvider;
    leadModel?: string;
    leadReasoningEffort?: AgentProfile['reasoningEffort'];
    theme?: RoomConfig['theme'];
  }) =>
    request<RoomConfig>('/api/rooms', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateRoom: (
    roomId: string,
    body: {
      name?: string;
      description?: string;
      projectEnvironment?: boolean;
      approvalPolicy?: ApprovalPolicy;
      previewUrl?: string;
      quickPrompts?: QuickPromptPreset[];
      theme?: RoomConfig['theme'];
      closingSummary?: ClosingSummaryPolicy;
    },
  ) =>
    request<RoomConfig>(`/api/rooms/${roomId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  removeRoom: (roomId: string) =>
    request<{ removed: boolean }>(`/api/rooms/${roomId}`, { method: 'DELETE' }),
  listFiles: (roomId: string, subPath = '', signal?: AbortSignal) =>
    request<FileEntry[]>(
      `/api/rooms/${roomId}/files?path=${encodeURIComponent(subPath)}`,
      { signal },
    ),
  readFileContent: (roomId: string, filePath: string, signal?: AbortSignal) =>
    request<FileContentPreview>(
      `/api/rooms/${roomId}/file-content?path=${encodeURIComponent(filePath)}`,
      { signal },
    ),
  addAgent: (
    roomId: string,
    body: {
      name: string;
      title: string;
      provider: CliProvider;
      model?: string;
      reasoningEffort?: AgentProfile['reasoningEffort'];
      instructions: string;
      sprite?: string;
      skills?: string[];
      mcpServers?: string[];
    },
  ) =>
    request<AgentProfile>(`/api/rooms/${roomId}/agents`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateAgent: (
    roomId: string,
    agentId: string,
    body: Partial<
      Pick<
        AgentProfile,
        | 'name'
        | 'title'
        | 'provider'
        | 'model'
        | 'instructions'
        | 'skills'
        | 'mcpServers'
      >
    > & {
      sprite?: string;
      reasoningEffort?: AgentProfile['reasoningEffort'] | '';
    },
  ) =>
    request<AgentProfile>(`/api/rooms/${roomId}/agents/${agentId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  removeAgent: (roomId: string, agentId: string) =>
    request<{ removed: boolean }>(`/api/rooms/${roomId}/agents/${agentId}`, {
      method: 'DELETE',
    }),
  runAgent: (roomId: string, agentId: string, prompt: string) =>
    request<RunTaskResult>(`/api/rooms/${roomId}/agents/${agentId}/run`, {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    }),
  dispatchTask: (roomId: string, agentId: string, body: DispatchTaskRequest) =>
    request<DispatchTaskResponse>(
      `/api/rooms/${roomId}/agents/${agentId}/dispatch`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  passThrough: (
    roomId: string,
    agentId: string,
    body: { prompt: string; async?: boolean; isolateWorktree?: boolean },
  ) =>
    request<DispatchTaskResponse>(
      `/api/rooms/${roomId}/agents/${agentId}/pass-through`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  stopAgent: (roomId: string, agentId: string, taskId?: string) =>
    request<{ stopped: boolean }>(
      `/api/rooms/${roomId}/agents/${agentId}/stop`,
      {
        method: 'POST',
        body: JSON.stringify({ taskId }),
      },
    ),
  resetAgentSession: (roomId: string, agentId: string) =>
    request<{ reset: boolean }>(
      `/api/rooms/${roomId}/agents/${agentId}/reset-session`,
      { method: 'POST' },
    ),
  getAgentMemory: (roomId: string, agentId: string, signal?: AbortSignal) =>
    request<AgentMemorySnapshot>(
      `/api/rooms/${roomId}/agents/${agentId}/memory`,
      { signal },
    ),
  updateAgentMemory: (
    roomId: string,
    agentId: string,
    body: {
      sharedMemory?: string;
      playbook?: string;
      memory?: string;
    },
  ) =>
    request<AgentMemorySnapshot>(
      `/api/rooms/${roomId}/agents/${agentId}/memory`,
      {
        method: 'PUT',
        body: JSON.stringify(body),
      },
    ),
  recordAgentMemory: (
    roomId: string,
    agentId: string,
    body: {
      scope?: 'self' | 'shared';
      section?: string;
      content: string;
      kind?: LessonEntry['kind'];
    },
  ) =>
    request<{ savedTo: string; entry: LessonEntry }>(
      `/api/rooms/${roomId}/agents/${agentId}/memory/record`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  evolveAgentPlaybook: (
    roomId: string,
    agentId: string,
    body: { rule: string; reason?: string },
  ) =>
    request<{ savedTo: string; entry: LessonEntry }>(
      `/api/rooms/${roomId}/agents/${agentId}/memory/playbook`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  getTaskWorktreeDiff: (roomId: string, taskId: string, signal?: AbortSignal) =>
    request<WorktreeDiffResult>(`/api/rooms/${roomId}/tasks/${taskId}/diff`, {
      signal,
    }),
  mergeTaskWorktree: (roomId: string, taskId: string) =>
    request<WorktreeMergeResult>(`/api/rooms/${roomId}/tasks/${taskId}/merge`, {
      method: 'POST',
    }),
  rollbackTaskWorktree: (roomId: string, taskId: string) =>
    request<{ rolledBack: boolean; restoredFiles: string[]; message: string }>(
      `/api/rooms/${roomId}/tasks/${taskId}/rollback`,
      { method: 'POST' },
    ),
  listGoals: (query: string, before?: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({ q: query, limit: '30' });
    if (before) params.set('before', before);
    return request<GoalListPage>(`/api/goals?${params}`, { signal });
  },
  getGoalHistory: (
    roomId: string,
    goalId: string,
    before?: string,
    signal?: AbortSignal,
  ) =>
    request<GoalHistoryPage>(
      `/api/rooms/${encodeURIComponent(roomId)}/goals/${encodeURIComponent(goalId)}${before ? '?before=' + encodeURIComponent(before) : ''}`,
      { signal },
    ),
  listTasks: (
    roomId: string,
    limit = 30,
    opts?: { agentId?: string; signal?: AbortSignal },
  ) =>
    request<TaskRecord[]>(
      `/api/rooms/${roomId}/tasks?limit=${limit}${opts?.agentId ? `&agentId=${encodeURIComponent(opts.agentId)}` : ''}`,
      { signal: opts?.signal },
    ),
  getTask: (roomId: string, taskId: string) =>
    request<TaskRecord>(`/api/rooms/${roomId}/tasks/${taskId}`),
  getDeliverySummary: (roomId: string, taskId: string, signal?: AbortSignal) =>
    request<DeliverySummary>(
      `/api/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskId)}/delivery`,
      { signal },
    ),
  getTaskDetail: (roomId: string, taskId: string, signal?: AbortSignal) =>
    request<TaskDetailResponse>(`/api/rooms/${roomId}/tasks/${taskId}/detail`, {
      signal,
    }),
  recallTaskLog: (
    roomId: string,
    taskId: string,
    opts?: { offset?: number; limit?: number; grep?: string },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    if (opts?.offset !== undefined) qs.set('offset', String(opts.offset));
    if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
    if (opts?.grep) qs.set('grep', opts.grep);
    const q = qs.toString();
    return request<TaskLogRecallResult>(
      `/api/rooms/${roomId}/tasks/${taskId}/log${q ? `?${q}` : ''}`,
      { signal },
    );
  },
  cleanupWorktree: (roomId: string, taskId: string) =>
    request<{ removed: boolean }>(
      `/api/rooms/${roomId}/tasks/${taskId}/worktree`,
      { method: 'DELETE' },
    ),
  listApprovals: (roomId: string, pendingOnly = true) =>
    request<ApprovalRequest[]>(
      `/api/rooms/${roomId}/approvals?pending=${pendingOnly ? 'true' : 'false'}`,
    ),
  resolveApproval: (
    roomId: string,
    approvalId: string,
    decision: ApprovalDecision,
    responseText?: string,
  ) =>
    request<ApprovalRequest>(
      `/api/rooms/${roomId}/approvals/${approvalId}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify({ decision, responseText }),
      },
    ),
  upsertSkill: (
    roomId: string,
    body: {
      id: string;
      description?: string;
      content: string;
      enabled?: boolean;
    },
  ) =>
    request<SkillAssignment>(`/api/rooms/${roomId}/skills`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  toggleSkill: (roomId: string, skillId: string, enabled: boolean) =>
    request<SkillAssignment>(`/api/rooms/${roomId}/skills/${skillId}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  removeSkill: (roomId: string, skillId: string) =>
    request<{ removed: boolean }>(`/api/rooms/${roomId}/skills/${skillId}`, {
      method: 'DELETE',
    }),
  upsertMcp: (roomId: string, body: McpServerConfig) =>
    request<McpServerConfig>(`/api/rooms/${roomId}/mcp`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  toggleMcp: (roomId: string, serverName: string, enabled: boolean) =>
    request<McpServerConfig>(
      `/api/rooms/${roomId}/mcp/${encodeURIComponent(serverName)}`,
      { method: 'PATCH', body: JSON.stringify({ enabled }) },
    ),
  removeMcp: (roomId: string, serverName: string) =>
    request<{ removed: boolean }>(
      `/api/rooms/${roomId}/mcp/${encodeURIComponent(serverName)}`,
      { method: 'DELETE' },
    ),
  listActiveTerminals: (signal?: AbortSignal) =>
    request<TerminalSessionSummary[]>('/api/terminals', { signal }),
  getLanStatus: () =>
    request<LanAccessStatus>('/api/lan/status', undefined, false, {
      requireToken: true,
    }),
  enableLan: (port?: number) =>
    request<LanAccessStatus>('/api/lan/enable', {
      method: 'POST',
      body: JSON.stringify(port !== undefined ? { port } : {}),
    }),
  disableLan: () =>
    request<LanAccessStatus>('/api/lan/disable', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  rotateLanCredentials: () =>
    request<LanAccessStatus>('/api/lan/rotate', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  revokeLanDevice: (deviceId: string) =>
    request<LanAccessStatus>(
      `/api/lan/devices/${encodeURIComponent(deviceId)}`,
      { method: 'DELETE' },
    ),
  getLanSession: () =>
    request<LanSessionStatus>('/api/lan/session', undefined, false, {
      skipTokenBootstrap: true,
    }),
  pairLanDevice: async (body: LanPairRequest) => {
    const res = await request<LanPairResponse>(
      '/api/lan/pair',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      false,
      { skipTokenBootstrap: true },
    );
    if (res.csrfToken) setClientSessionToken(res.csrfToken);
    return res;
  },
  logoutLanDevice: () =>
    request<{ ok: boolean }>(
      '/api/lan/logout',
      { method: 'POST', body: JSON.stringify({}) },
      false,
      { skipTokenBootstrap: true },
    ),
};
