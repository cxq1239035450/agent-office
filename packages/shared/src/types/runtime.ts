import type {
  AgentProfile,
  CliProvider,
  ReasoningEffort,
  RoomConfig,
} from './workspace.js';
import type { OfficeEvent } from './events.js';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'stalled'
  | 'cancelled';

export type TaskRouteMode = 'router' | 'pass_through' | 'delegated';

/** Deterministic checks are kept separate from the reviewer's reported evidence. */
export interface QualityCheck {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  /** A failed check could not run reliably and must not authorize a repair. */
  inconclusive?: boolean;
  evidence: string;
}

/** A verdict applies only to the recorded version, never to an entire CLI session. */
export interface TaskReview {
  /** Verification ran on this exact review candidate before independent review. */
  projectVerified?: boolean;
  projectChecking?: boolean;
  status:
    | 'pending'
    | 'reviewing'
    | 'passed'
    | 'changes_requested'
    | 'blocked'
    | 'stale'
    | 'reworking'
    | 'superseded';
  round: number;
  reviewerId?: string;
  reviewerName?: string;
  reviewerModel?: string;
  /** Override used by the independent reviewer. */
  reviewerReasoningEffort?: ReasoningEffort;
  reviewTaskId?: string;
  reworkTaskId?: string;
  /** Who must decide what happens next when automatic processing stops. */
  decisionBy?: 'lead' | 'user';
  /** The original model cannot be inferred retroactively. A missing reviewer can be configured and retried. */
  modelSetup?: { role: 'worker' | 'reviewer'; agentId?: string };
  fingerprint?: string;
  issues: string[];
  evidence: string[];
  checks: QualityCheck[];
  updatedAt: string;
}

export interface TaskRecord {
  id: string;
  roomId: string;
  agentId: string;
  agentName: string;
  provider: CliProvider;
  /** Model selected at dispatch, not the member's editable current profile. */
  model?: string;
  /** Explicit reasoning override at dispatch, absent for CLI defaults and older tasks. */
  reasoningEffort?: ReasoningEffort;
  reviewOf?: string;
  reworkOf?: string;
  review?: TaskReview;
  routeMode: TaskRouteMode;
  parentTaskId?: string;
  /** Immutable authorization / scope boundary bound to this task */
  mandate?: string;
  prompt: string;
  status: TaskStatus;
  /** Inline concise result summary kept in context */
  summary?: string;
  /** Out-of-band spilled log file path (.agent-office/runs/<taskId>.log) */
  logPath?: string;
  /** Isolated Git worktree directory if created */
  worktreePath?: string;
  /** Isolated Git worktree branch name */
  worktreeBranch?: string;
  /** CLI session/thread ID for Pass-Through fast-path continuity */
  sessionId?: string;
  /** Timestamp if isolated worktree changes were merged back into room folder */
  mergedAt?: string;
  /** Tasks that must settle (and be accepted) before this delegated task starts. */
  dependsOn?: string[];
  /** Structured delivery report handed to the lead and dependent tasks (longer than `summary`). */
  report?: string;
  error?: string;
  heartbeatAt: string;
  createdAt: string;
  completedAt?: string;
}

/** Decisions a human can make. */
export type ApprovalDecision = 'approved' | 'rejected';

/** `expired` means nobody answered in time; it is not a rejection. */
export type ApprovalStatus = 'pending' | ApprovalDecision | 'expired';

export interface ApprovalRequest {
  id: string;
  roomId: string;
  agentId: string;
  agentName: string;
  taskId?: string;
  question: string;
  status: ApprovalStatus;
  responseText?: string;
  createdAt: string;
  /** When an unanswered request closes as `expired`. */
  expiresAt?: string;
  resolvedAt?: string;
}

export interface TaskLogRecallResult {
  taskId: string;
  logPath: string;
  totalLines: number;
  matchedLines: number;
  offsetLines: number;
  limitLines: number;
  lines: string[];
}

/** Single tool/command action step reconstructed from a task's NDJSON stream log. */
export interface TaskDetailStep {
  id: string;
  kind: 'command' | 'mcp';
  title: string;
  status?: string;
}

/** Rich, un-truncated task report returned for the double-click Task Detail Modal. */
export interface TaskDetailResponse {
  task: TaskRecord;
  /** Complete un-truncated assistant report / output (falls back to task.summary) */
  fullResponse: string;
  /** All assistant text messages emitted during the run */
  messages: string[];
  /** Executed shell commands and MCP tool invocations */
  steps: TaskDetailStep[];
  /** Optional token usage reported at turn completion */
  usage?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
  };
}

export interface DispatchTaskRequest {
  prompt: string;
  routeMode?: TaskRouteMode;
  parentTaskId?: string;
  mandate?: string;
  /** Run asynchronously and return taskId immediately (non-blocking) */
  async?: boolean;
  /** Create an isolated Git worktree for worker tasks when inside a Git repo */
  isolateWorktree?: boolean;
  /** Automatically wake Lead Agent with Inline summary + Spill handle upon completion */
  autoWakeLead?: boolean;
  /** Explicit sessionId override; pass_through automatically uses stored agent session */
  sessionId?: string;
  /** Delegated only: start after these tasks in the same room settle, with their reports in context. */
  dependsOn?: string[];
}

/** Body of `POST /api/rooms/:roomId/tasks/wait` (Fork-Join barrier). */
export interface WaitForTasksRequest {
  /** Tasks to await; when omitted the server awaits all children of `waiterTaskId` (or the active lead task). */
  taskIds?: string[];
  /** Lead task whose Watchdog is paused while waiting. */
  waiterTaskId?: string;
  /** Server-side wait budget in milliseconds (clamped to 1 000 – 1 800 000, default 900 000). */
  timeoutMs?: number;
  /** `any` returns as soon as at least one target settles (default `all`). */
  returnWhen?: 'all' | 'any';
}

/** Barrier result; `timedOut` with `allCompleted: false` means the budget elapsed before every task finished. */
export interface WaitForTasksResult {
  allCompleted: boolean;
  timedOut: boolean;
  total: number;
  completedCount: number;
  pendingCount: number;
  tasks: Array<
    Pick<TaskRecord, 'id' | 'agentId' | 'agentName' | 'status'> &
      Partial<
        Pick<
          TaskRecord,
          | 'summary'
          | 'error'
          | 'worktreeBranch'
          | 'logPath'
          | 'completedAt'
          | 'review'
          | 'report'
        >
      > & {
        /** ID of the latest attempt (a rework replacement) whose result is reported here. */
        effectiveTaskId?: string;
      }
  >;
  /** Targets that have not settled yet, to pass to the next wait. */
  pendingTaskIds: string[];
}

/** Why a dispatched task does not start right away. */
export interface DispatchQueueNotice {
  reason: 'agent_busy' | 'room_limit' | 'dependencies';
  /** Tasks ahead of this one (agent queue) or unsettled dependencies. */
  ahead: number;
  message: string;
}

export interface DispatchTaskResponse {
  task: TaskRecord;
  /** Populated when async === false */
  output?: string;
  /** Present when the task waits for its agent, the room limit or dependencies. */
  queue?: DispatchQueueNotice;
}

export interface RunTaskRequest {
  /** Set internally only for version-bound, fresh-session review tasks. */
  readOnlyReview?: boolean;
  taskId?: string;
  room: RoomConfig;
  agent: AgentProfile;
  prompt: string;
  mandate?: string;
  routeMode?: TaskRouteMode;
  /** Working directory override (e.g., isolated Git worktree path) */
  workingDir?: string;
  sessionId?: string;
  /** Recent inline context summary when continuing a thread without native CLI resume */
  priorSummary?: string;
  /** Pre-assembled workspace + per-agent long-term memory & playbook context */
  memoryContext?: string;
  /** Pre-assembled bound SKILL.md paths & instructions for this agent */
  skillContext?: string;
  /** Delegated runs: team goal, sibling tasks, upstream reports and the delivery-report format. */
  teamBrief?: string;
  /** Per-run TEMP/TMP root inside the isolated checkout; never reviewed and removed after the run. */
  scratchDir?: string;
}

export interface RunTaskResult {
  success: boolean;
  output: string;
  summary?: string;
  sessionId?: string;
  error?: string;
  taskId?: string;
  logPath?: string;
  worktreePath?: string;
  worktreeBranch?: string;
}

export type OfficeEventListener = (event: OfficeEvent) => void;

export type HeartbeatListener = (
  chunk: string,
  stream: 'stdout' | 'stderr',
) => void;

export interface ProviderModelOption {
  id: string;
  label: string;
  /** Native levels advertised by this model. Empty means unsupported, absent means unknown. */
  reasoningEfforts?: ReasoningEffort[];
}

export interface ProviderAvailability {
  available: boolean;
  reason?: string;
  version?: string;
  defaultModel?: string;
  models?: ProviderModelOption[];
}

export interface CliRuntimeAdapter {
  readonly provider: CliProvider;
  checkAvailable(): Promise<ProviderAvailability>;
  runTask(
    request: RunTaskRequest,
    onEvent: OfficeEventListener,
    onOutput?: HeartbeatListener,
  ): Promise<RunTaskResult>;
  stopTask(roomId: string, agentId: string, taskId?: string): Promise<void>;
}
