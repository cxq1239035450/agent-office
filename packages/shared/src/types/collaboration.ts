/** Modes describe the user's intent. TaskRouteMode remains the transport between individual members. */
export const COLLABORATION_MODES = [
  'auto',
  'solo',
  'supervisor',
  'hive',
  'pipeline',
  'roundtable',
  'arena',
  'swarm',
] as const;

export type CollaborationMode = (typeof COLLABORATION_MODES)[number];
export type ExecutionMode = Exclude<CollaborationMode, 'auto'>;
export const MODE_LABELS: Record<CollaborationMode, string> = {
  auto: '自动模式',
  solo: '独立执行',
  supervisor: '主管派发',
  hive: '蜂巢协作',
  pipeline: '流水线',
  roundtable: '圆桌会议',
  arena: '多引擎对比',
  swarm: '自组织协作',
};
export const MODE_DESCRIPTIONS: Record<CollaborationMode, string> = {
  auto: '按任务选择成员和协作方式',
  solo: '指定一位成员独立完成',
  supervisor: '由主管决定是否拆分任务',
  hive: '多位专员并行分工，统一汇总',
  pipeline: '按顺序交接，每步沿用上一步成果',
  roundtable: '多轮讨论，汇总共识与分歧',
  arena: '各引擎独立完成同一任务，并排比较后选择',
  swarm: '成员认领任务，按需请求协助',
};
export const COLLABORATION_LIMIT = 8;
export const COLLABORATION_TIMEOUTS = [10, 30, 60, 120] as const;

export interface PipelineStage {
  agentId: string;
  instruction?: string;
  when?: 'always' | 'changes';
}

export interface CollaborationOptions {
  mode: CollaborationMode;
  /** User order is significant for pipeline steps and tied bids. */
  memberIds?: string[];
  /** Automatic routing may be limited to a single CLI. */
  singleOnly?: boolean;
  maxMembers?: number;
  rounds?: number;
  timeoutMinutes?: number;
  onFailure?: 'stop' | 'retry';
  /** Optional human approval between stages, rounds, or before selecting an arena candidate. */
  checkpoint?: boolean;
  arenaOutput?: 'proposal' | 'implementation';
  stages?: PipelineStage[];
  /** A failed pipeline may reuse previously accepted, explicitly linked steps. */
  resumeFrom?: string;
}

export interface CollaborationPlan {
  requestedMode: CollaborationMode;
  mode: ExecutionMode;
  /** User explicitly prohibited changes, or this mode only collects analysis. */
  readOnly?: boolean;
  memberIds: string[];
  rounds?: number;
  reason: string;
  /** Members automatic routing passed over because their engine cannot run right now. */
  skipped?: Array<{ agentId: string; reason: string }>;
}

export interface CollaborationStep {
  kind:
    | 'assignment'
    | 'stage'
    | 'discussion'
    | 'proposal'
    | 'candidate'
    | 'claim'
    | 'help';
  index: number;
  round?: number;
  /** Bounded protocol fields produced only by the runtime; checked against the active roster. */
  claimId?: number;
  help?: { memberId: string; question: string };
  /** True only on server-created isolated, non-writing analysis calls. */
  readOnly?: boolean;
}

export interface CollaborationTicket {
  id: number;
  title: string;
  memberId?: string;
  memberName?: string;
  reused?: boolean;
  taskId?: string;
  status: 'open' | 'claimed' | 'running' | 'done' | 'blocked' | 'skipped';
  /** Where the ticket came from, including a member's bounded request for help. */
  source?: string;
}

/** Stored per task so history never depends on today's UI preferences. */
export interface CollaborationTrace extends CollaborationPlan {
  step?: CollaborationStep;
  stage?: string;
  round?: number;
  planned?: number;
  board?: CollaborationTicket[];
  winnerTaskId?: string;
  decision?: string;
  /** Only saved on pipeline roots for validated resume. */
  pipeline?: CollaborationOptions;
}
