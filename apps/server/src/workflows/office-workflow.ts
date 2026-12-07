import type { ResumeWorkflowRequest, StartWorkflowRequest, WorkflowRun } from '@agent-office/shared';

export const WORKFLOW_ID = 'office-dispatch';
export const APPROVAL_STEP = 'approve-dispatch';
export interface WorkflowInput extends StartWorkflowRequest {
  roomId: string;
}

type AuthorizedInput = WorkflowInput & { approved: boolean; comment?: string };
export interface WorkflowOutcome {
  status: Extract<WorkflowRun['status'], 'completed' | 'rejected' | 'failed'>;
  taskId?: string;
  summary?: string;
  error?: string;
}

