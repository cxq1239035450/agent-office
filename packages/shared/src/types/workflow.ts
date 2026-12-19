import type { TaskReview } from './runtime.js';

export type WorkflowStatus =
  | 'running'
  | 'suspended'
  | 'completed'
  | 'failed'
  | 'rejected'
  | 'reviewing'
  | 'changes_requested'
  | 'blocked';

export interface WorkflowAvailability {
  available: boolean;
  reason?: string;
}

export interface StartWorkflowRequest {
  prompt: string;
  workerId?: string;
  parentTaskId?: string;
  requireApproval?: boolean;
}

export interface ResumeWorkflowRequest {
  approved: boolean;
  comment?: string;
}

export interface WorkflowRun {
  review?: TaskReview;
  id: string;
  roomId: string;
  prompt: string;
  status: WorkflowStatus;
  createdAt: string;
  updatedAt: string;
  workerId?: string;
  targetName?: string;
  taskId?: string;
  summary?: string;
  error?: string;
}
