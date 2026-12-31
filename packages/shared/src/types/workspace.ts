/** Local CLI used to execute a task; the built-in workflow service handles orchestration. */
export const CLI_ENGINES = {
  codex: {
    label: 'Codex CLI',
    binary: 'codex',
    env: 'AGENT_OFFICE_CODEX_BIN',
    mcp: 'file',
    readOnly: true,
    resume: true,
  },
  antigravity: {
    label: 'Antigravity CLI',
    binary: 'agy',
    env: 'AGENT_OFFICE_AGY_BIN',
    mcp: 'file',
    readOnly: true,
    resume: true,
  },
  factory: {
    label: 'Factory CLI',
    binary: 'droid',
    env: 'AGENT_OFFICE_FACTORY_BIN',
    mcp: 'file',
    readOnly: true,
    resume: true,
  },
  claude: {
    label: 'Claude Code',
    binary: 'claude',
    env: 'AGENT_OFFICE_CLAUDE_BIN',
    mcp: 'flag',
    readOnly: true,
    resume: true,
  },
} as const;

/** Supported engine keys in UI order. */
export type CliProvider = keyof typeof CLI_ENGINES;
export const CLI_PROVIDERS = Object.keys(CLI_ENGINES) as CliProvider[];

/** Treat provider aliases and reasoning levels as one model when assigning an independent reviewer. */
export function normalizeReviewModelKey(model?: string): string | undefined {
  const id = model
    ?.trim()
    .toLowerCase()
    .replace(/^(openai|anthropic|google)\//, '')
    .replace(/-(none|low|medium|high|xhigh|max)$/, '');
  if (!id || /^(custom:|auto$|default$)|(?:^|-)latest(?:-|$)/i.test(id))
    return undefined;
  // Claude Code accepts moving aliases. They cannot prove independence from a specific release of that family.
  const claude =
    /^(?:claude-(?:\d+(?:[.-]\d+)*-)?)?(sonnet|opus|haiku)(?:-[\d.-]+)?(?:\[1m\])?$/.exec(
      id,
    );
  return claude ? 'claude-' + claude[1] : id;
}

/**
 * Workspace operation approval policy (Codex-style 3-tier permission selector):
 * - `ask`: Always ask before editing external files or accessing the internet.
 * - `auto`: Workspace-scoped auto approval; only prompt on detected risky actions.
 * - `full_access`: Unrestricted internet & filesystem access (requires explicit local grant).
 */
export const APPROVAL_POLICIES = ['ask', 'auto', 'full_access'] as const;
export type ApprovalPolicy = (typeof APPROVAL_POLICIES)[number];

/**
 * When the lead writes the closing summary. `team` (default): only when two or more members took
 * part. `always`: also after a task one specialist finished alone.
 */
export const CLOSING_SUMMARY_POLICIES = ['team', 'always'] as const;
export type ClosingSummaryPolicy = (typeof CLOSING_SUMMARY_POLICIES)[number];

/** CLI-level allowlists. A specific model can support a smaller selection. */
export const CLI_EFFORTS = {
  codex: [
    'none',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
    'persistent',
  ],
  antigravity: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  factory: ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
} as const satisfies Record<CliProvider, readonly string[]>;

/** Native CLI reasoning level. An absent override leaves the CLI configuration intact. */
export type ReasoningEffort = (typeof CLI_EFFORTS)[CliProvider][number];

/**
 * Agent topological role within a workspace room:
 * - `lead`: Thin Router coordinating task decomposition, delegation, and synthesis.
 * - `worker`: Specialist executing scoped mandates (optionally inside isolated Git worktrees).
 */
export type AgentRoleType = 'lead' | 'worker';

/** Mapping of a mounted `SKILL.md` playbook inside a workspace room. */
export interface SkillAssignment {
  /** Skill unique ID or folder name */
  id: string;
  /** Path to SKILL.md (global or room-local) */
  path: string;
  enabled: boolean;
}

/** Configuration for an external or built-in Model Context Protocol (MCP) server. */
export interface McpServerConfig {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  enabled: boolean;
}

/** 2.5D isometric avatar & desk slot assignment for an agent. */
export interface AgentAvatarConfig {
  sprite: string;
  deskIndex: number;
  accentColor: string;
}

/** Persistent profile of a room member stored in `<workspace>/.agent-office/room.json`. */
export interface AgentProfile {
  id: string;
  name: string;
  title: string;
  roleType: AgentRoleType;
  provider: CliProvider;
  /** Model ID understood by the selected local CLI. */
  model?: string;
  /** Optional, per member and independent of tool permissions. */
  reasoningEffort?: ReasoningEffort;
  /** Responsibility / system instructions */
  instructions: string;
  skills: string[];
  mcpServers: string[];
  avatar: AgentAvatarConfig;
}

/** Role-aware 1-click prompt template displayed above the studio command dock. */
export interface QuickPromptPreset {
  id: string;
  label: string;
  prompt: string;
  /** 'lead' | 'worker' | specific agentId | 'all' */
  target?: string;
}

/**
 * Canonical workspace room configuration persisted in `<folderPath>/.agent-office/room.json`.
 * Traveling with the project folder allows zero-loss workspace recovery across machines.
 */
export interface RoomConfig {
  /** Local opt-in for running dependency installation and project checks in isolated worktrees. */
  projectEnvironment?: boolean;
  /** Workspace operation approval policy (`ask` | `auto` | `full_access`); defaults to `auto`. */
  approvalPolicy?: ApprovalPolicy;
  /** Who reports back after directly assigned work; defaults to `team`. */
  closingSummary?: ClosingSummaryPolicy;
  id: string;
  name: string;
  /** Absolute path to the local workspace folder managed by this room */
  folderPath: string;
  description?: string;
  /** Optional live preview URL associated with this workspace (e.g. http://127.0.0.1:3002/zh) */
  previewUrl?: string;
  /** Customizable 1-click quick action prompts for this workspace */
  quickPrompts?: QuickPromptPreset[];
  theme: 'modern' | 'retro' | 'studio';
  leadAgentId: string;
  agents: AgentProfile[];
  mcpServers: McpServerConfig[];
  skills: SkillAssignment[];
  createdAt: string;
  updatedAt: string;
}

/** Single append-only historical reflection item stored in `agents/<agentId>/lessons.jsonl`. */
export interface LessonEntry {
  timestamp: string;
  taskId?: string;
  agentId: string;
  kind: 'insight' | 'playbook' | 'pitfall' | 'feedback';
  summary: string;
}

/** Complete snapshot of a member's folder-based long-term memory, SOP playbook, and CLI session status. */
export interface AgentMemorySnapshot {
  roomId: string;
  agentId: string;
  agentFolder: string;
  sharedMemoryPath: string;
  sharedMemory: string;
  playbookPath: string;
  playbook: string;
  memoryPath: string;
  memory: string;
  lessonsPath: string;
  recentLessons: LessonEntry[];
  hasActiveSession: boolean;
  sessionId?: string;
}

export interface WorktreeDiffFile {
  status: string;
  path: string;
}

export interface WorktreeDiffResult {
  taskId: string;
  worktreePath?: string;
  worktreeBranch?: string;
  files: WorktreeDiffFile[];
  diffText: string;
}

export interface WorktreeMergeResult {
  merged: boolean;
  appliedFiles: string[];
  conflicts?: string[];
  canRollback?: boolean;
  message: string;
}

export interface FileContentPreview {
  path: string;
  size: number;
  truncated: boolean;
  content: string;
}
