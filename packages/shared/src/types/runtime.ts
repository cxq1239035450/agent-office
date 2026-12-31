import type {
  AgentProfile,
  CliProvider,
  ReasoningEffort,
  RoomConfig,
  WorktreeDiffFile,
} from './workspace.js';
import type { OfficeEvent } from './events.js';
import type { EngineFailure, EngineFailureKind } from '../engines.js';
import type {
  CollaborationOptions,
  CollaborationTrace,
} from './collaboration.js';

/** Interrupted runs keep their checkout and require an explicit decision before another attempt. */
export type TaskStatus =
  | 'interrupted'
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

/** A note the user left on one line of a task's diff. `line` counts in the new version of the file. */
export interface ReviewComment {
  path: string;
  line?: number;
  text: string;
}

/** Structured handoff expectations supplied when delegating or chaining a task. */
export interface TaskHandoffMetadata {
  /** Files or path globs this worker is expected to own/edit (used to prevent sibling collisions). */
  expectedFiles?: string[];
  /** Verification command(s) the worker should run before delivering. */
  verifyCommand?: string;
  /** Additional structured handoff context, decisions, or constraints from Lead or upstream. */
  handoffNotes?: string;
}

/** Parsed sections of a worker's `[交付报告]` delivery report. */
export interface ParsedDeliveryReport {
  conclusion?: string;
  changes?: string;
  verification?: string;
  risks?: string;
  raw: string;
}

/** Compact task node used to render clickable handoff lineage across parent/upstream/children/review/rework. */
export interface TaskLineageNode {
  id: string;
  agentId: string;
  agentName: string;
  routeMode: TaskRouteMode;
  status: TaskStatus;
  promptPreview: string;
  summaryPreview?: string;
  worktreeBranch?: string;
  changedFilesCount?: number;
  integratedFromCount?: number;
  reviewStatus?: TaskReview['status'];
  reviewRound?: number;
  mergedAt?: string;
  createdAt: string;
  completedAt?: string;
}

/** Complete clickable handoff lineage around a task (returned in TaskDetailResponse). */
export interface TaskHandoffLineage {
  parent?: TaskLineageNode;
  upstream: TaskLineageNode[];
  children: TaskLineageNode[];
  reviewOf?: TaskLineageNode;
  reworkOf?: TaskLineageNode;
  reviews: TaskLineageNode[];
  rework?: TaskLineageNode;
}

/** How one specialist involved another without going through the lead. */
export const PEER_KINDS = ['consult', 'handoff'] as const;
export type PeerKind = (typeof PEER_KINDS)[number];

/** Set on a task that a colleague started: a read-only question or a handed-over piece of work. */
export interface TaskPeerLink {
  kind: PeerKind;
  /** The asking specialist's task, which is also this task's `parentTaskId`. */
  fromTaskId: string;
  fromAgentId: string;
  fromAgentName: string;
}

/** Sidebar entry without CLI prompts, private logs, checkout paths or session identifiers. */
export interface GoalListItem {
  /** Original user turn. */
  id: string;
  roomId: string;
  agentId: string;
  agentName: string;
  /** Single-line excerpt of the original instruction, never a generated review prompt. */
  prompt: string;
  /** Most recent user turn, excluding internal tasks. */
  latestId: string;
  latestAt: string;
  status: TaskStatus;
  turnCount: number;
}

/** Cursor points to the last user turn returned, so new dispatches never shift older pages. */
export interface GoalListPage {
  items: GoalListItem[];
  before?: string;
}

/** The initial instruction is always present, even when browsing older replies. */
export interface GoalHistoryPage {
  tasks: TaskRecord[];
  before?: string;
}

/** Persisted task or one of its related execution records. */
export interface TaskRecord {
  /** Resolved routing snapshot, not inferred from mutable preferences or prompt text. */
  collaboration?: CollaborationTrace;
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
  /** Original user goal for a follow-up. This is never a delegation or an approval link. */
  goalId?: string;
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
  /** Structured handoff contract passed at dispatch (file ownership, verify command, notes). */
  handoff?: TaskHandoffMetadata;
  /** Verified worktree changed files captured when the task settled (bounded snapshot). */
  changedFiles?: WorktreeDiffFile[];
  /** Effective upstream task IDs whose independently passed worktree changes were synthesized into this task's worktree baseline. */
  integratedFrom?: string[];
  /** Present when a colleague, not the lead or the user, started this task. */
  peer?: TaskPeerLink;
  /** Set when the run failed because of its engine or account rather than the work itself. */
  engineFailure?: EngineFailure;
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
  /** Parsed `[交付报告]` sections when present on the task report or final response. */
  deliveryReport?: ParsedDeliveryReport;
  /** Server-resolved clickable handoff lineage (parent, upstream deps, children, review/rework). */
  lineage?: TaskHandoffLineage;
}

/** One instruction for the room router or a specialist. */
export interface DispatchTaskRequest {
  prompt: string;
  /** Only for a new conversation with the lead. Child metadata is assigned by the runtime. */
  collaboration?: CollaborationOptions;
  /** Enable hive coordination for a new lead turn only. Does not grant any additional permissions. */
  hive?: boolean;
  routeMode?: TaskRouteMode;
  parentTaskId?: string;
  /** Start a goal without borrowing or overwriting the member's general CLI session. */
  newGoal?: boolean;
  /** Continue a user goal in the same workspace. Mutually exclusive with newGoal. */
  goalId?: string;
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
  /** Expected file paths/globs this worker owns (prevents sibling edit collisions). */
  expectedFiles?: string[];
  /** Verification command(s) the worker should run before delivering. */
  verifyCommand?: string;
  /** Structured handoff notes, decisions, or integration constraints for the worker. */
  handoffNotes?: string;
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
          | 'mergedAt'
          | 'review'
          | 'report'
          | 'dependsOn'
          | 'handoff'
          | 'changedFiles'
          | 'integratedFrom'
          | 'engineFailure'
        >
      > & {
        /** ID of the latest attempt (a rework replacement) whose result is reported here. */
        effectiveTaskId?: string;
        /** Parsed concise conclusion from the delivery report when available. */
        conclusion?: string;
      }
  >;
  /** Targets that have not settled yet, to pass to the next wait. */
  pendingTaskIds: string[];
}

/** Why a dispatched task does not start right away. */
export interface DispatchQueueNotice {
  reason:
    | 'agent_busy'
    | 'room_limit'
    | 'engine_limit'
    | 'engine_cooldown'
    | 'dependencies';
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

/** Body of `POST /api/rooms/:roomId/peer`: a specialist asks or hands work to a colleague. */
export interface PeerRequest {
  kind: PeerKind;
  /** The asking specialist's running task. */
  fromTaskId: string;
  fromAgentId: string;
  toAgentId: string;
  /** The question (consult) or the instruction (handoff). */
  prompt: string;
  expectedFiles?: string[];
  verifyCommand?: string;
  handoffNotes?: string;
}

/** `awaiting_user` means the room asks before work changes hands; the task starts once approved. */
export interface PeerResponse {
  status: 'started' | 'awaiting_user';
  task?: TaskRecord;
  approvalId?: string;
  queue?: DispatchQueueNotice;
  message: string;
}

export interface RunTaskRequest {
  /** Persist the native CLI session as soon as it is known, including before an unexpected exit. */
  onSessionId?: (id: string) => void;
  /** Set internally for version-bound reviews and stateless, read-only collaboration stages. */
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
  /** Actual execution model reported by the CLI (used to backfill TaskRecord.model when unset). */
  model?: string;
  error?: string;
  /** Cause an adapter recognised itself; otherwise the runtime classifies `error`. */
  failureKind?: EngineFailureKind;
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
