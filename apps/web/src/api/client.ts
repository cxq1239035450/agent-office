import type {
  OfficeSnapshot,
  AgentMemorySnapshot,
  AgentProfile,
  ApprovalRequest,
  ApprovalStatus,
  CliProvider,
  DispatchTaskRequest,
  DispatchTaskResponse,
  FileContentPreview,
  LessonEntry,
  McpServerConfig,
  ProviderModelOption,
  QuickPromptPreset,
  RoomConfig,
  RunTaskResult,
  SkillAssignment,
  TaskDetailResponse,
  TaskLogRecallResult,
  TaskRecord,
  WorktreeDiffResult,
  WorktreeMergeResult,
} from '@agent-office/shared';

export interface ProviderHealth {
  available: boolean;
  version?: string;
  defaultModel?: string;
  models?: ProviderModelOption[];
}

export interface HealthResponse {
  ok: boolean;
  providers: {
    antigravity: ProviderHealth;
    codex: ProviderHealth;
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

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await fetch(url, { ...init, headers });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/**
 * Centralized typed HTTP client for all `/api/*` server endpoints.
 * UI components must call methods on `api` rather than invoking raw `fetch` directly.
 */
export const api = {
  getSnapshot: (signal?: AbortSignal) => request<OfficeSnapshot>('/api/snapshot', { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) }),
  getHealth: () => request<HealthResponse>('/api/health'),
  listRooms: (signal?: AbortSignal) => request<RoomConfig[]>('/api/rooms', { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) }),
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
      previewUrl?: string;
      quickPrompts?: QuickPromptPreset[];
      theme?: RoomConfig['theme'];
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
    > & { sprite?: string },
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
  dispatchTask: (
    roomId: string,
    agentId: string,
    body: DispatchTaskRequest,
  ) =>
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
    request<{ stopped: boolean }>(`/api/rooms/${roomId}/agents/${agentId}/stop`, {
      method: 'POST',
      body: JSON.stringify({ taskId }),
    }),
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
    request<WorktreeDiffResult>(
      `/api/rooms/${roomId}/tasks/${taskId}/diff`,
      { signal },
    ),
  mergeTaskWorktree: (roomId: string, taskId: string) =>
    request<WorktreeMergeResult>(
      `/api/rooms/${roomId}/tasks/${taskId}/merge`,
      { method: 'POST' },
    ),
  rollbackTaskWorktree: (roomId: string, taskId: string) =>
    request<{ rolledBack: boolean; restoredFiles: string[]; message: string }>(
      `/api/rooms/${roomId}/tasks/${taskId}/rollback`,
      { method: 'POST' },
    ),
  listTasks: (roomId: string, limit = 30, signal?: AbortSignal) =>
    request<TaskRecord[]>(`/api/rooms/${roomId}/tasks?limit=${limit}`, { signal }),
  getTask: (roomId: string, taskId: string) =>
    request<TaskRecord>(`/api/rooms/${roomId}/tasks/${taskId}`),
  getTaskDetail: (roomId: string, taskId: string, signal?: AbortSignal) =>
    request<TaskDetailResponse>(`/api/rooms/${roomId}/tasks/${taskId}/detail`, { signal }),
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
    decision: Exclude<ApprovalStatus, 'pending'>,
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
    body: { id: string; description?: string; content: string; enabled?: boolean },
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
};
