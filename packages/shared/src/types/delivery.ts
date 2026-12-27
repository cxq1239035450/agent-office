import type {
  ParsedDeliveryReport,
  QualityCheck,
  TaskReview,
  TaskStatus,
  TaskRouteMode,
} from './runtime.js';
import type { WorktreeDiffFile } from './workspace.js';
import type { CollaborationTrace, CollaborationStep } from './collaboration.js';

/** Evidence for one original assignment. A replacement changes effectiveTaskId, not the assignment count. */
export interface DeliveryAssignment {
  step?: CollaborationStep;
  id: string;
  effectiveTaskId: string;
  agentName: string;
  goal: string;
  status: TaskStatus;
  /** Settled means a reply is available, including failures and requests for changes. */
  settled: boolean;
  error?: string;
  dependencies: string[];
  /** Only worker-authored statements. These must never authorize a merge. */
  reported: Omit<ParsedDeliveryReport, 'raw'>;
  /** File metadata observed in the worktree, separate from the worker's claimed edits. */
  files: WorktreeDiffFile[];
  fileCount: number;
  mergedAt?: string;
  checks: QualityCheck[];
  review?: Pick<
    TaskReview,
    'status' | 'reviewerName' | 'issues' | 'evidence' | 'round'
  >;
}

/** Read-only, room-scoped delivery view. No session IDs, local logs or working directories. */
export interface DeliverySummary {
  collaboration?: Omit<CollaborationTrace, 'pipeline'>;
  roomId: string;
  taskId: string;
  goal: string;
  agentName: string;
  routeMode: TaskRouteMode;
  status: TaskStatus;
  summary?: string;
  delegated: boolean;
  hive: boolean;
  total: number;
  settled: number;
  /** Bounded list. The counts include assignments beyond this page. */
  assignments: DeliveryAssignment[];
}
