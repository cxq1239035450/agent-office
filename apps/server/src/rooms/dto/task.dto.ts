import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type {
  ApprovalDecision,
  CollaborationOptions,
  DispatchTaskRequest,
  PeerKind,
  PeerRequest,
  ReviewComment,
  TaskRouteMode,
} from '@agent-office/shared';
import { APPROVAL_DECISIONS, PEER_KINDS, TASK_ROUTE_MODES } from './constants';

/** `POST /api/rooms/broadcast` body. */
export class BroadcastDto {
  @IsString()
  prompt: string;

  @IsOptional()
  @IsString()
  mandate?: string;
}

/** `POST /api/rooms/:roomId/agents/:agentId/dispatch` body (also sent by the orchestrator MCP). */
export class DispatchTaskDto implements DispatchTaskRequest {
  @IsString()
  prompt: string;

  // Structural and room-specific checks are shared by HTTP and internal callers.
  @IsOptional()
  @IsObject()
  collaboration?: CollaborationOptions;

  @IsOptional()
  @IsBoolean()
  hive?: boolean;

  @IsOptional()
  @IsIn(TASK_ROUTE_MODES)
  routeMode?: TaskRouteMode;

  @IsOptional()
  @IsString()
  parentTaskId?: string;

  @IsOptional()
  @IsBoolean()
  newGoal?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  goalId?: string;

  @IsOptional()
  @IsString()
  mandate?: string;

  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @IsOptional()
  @IsBoolean()
  isolateWorktree?: boolean;

  @IsOptional()
  @IsBoolean()
  autoWakeLead?: boolean;

  @IsOptional()
  @IsString()
  sessionId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  dependsOn?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(40)
  @IsString({ each: true })
  expectedFiles?: string[];

  @IsOptional()
  @IsString()
  verifyCommand?: string;

  @IsOptional()
  @IsString()
  handoffNotes?: string;
}

/** `POST /api/rooms/:roomId/peer` body (sent by `ask_colleague` and `handoff_to_colleague`). */
export class PeerRequestDto implements PeerRequest {
  @IsIn(PEER_KINDS)
  kind: PeerKind;

  @IsString()
  fromTaskId: string;

  @IsString()
  fromAgentId: string;

  @IsString()
  toAgentId: string;

  @IsString()
  prompt: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(40)
  @IsString({ each: true })
  expectedFiles?: string[];

  @IsOptional()
  @IsString()
  verifyCommand?: string;

  @IsOptional()
  @IsString()
  handoffNotes?: string;
}

/** `POST /api/rooms/:roomId/peer/:taskId/cancel` body. */
export class CancelPeerDto {
  @IsString()
  fromTaskId: string;
}

/** One note the user left on a line of a task's diff. */
export class ReviewCommentDto implements ReviewComment {
  @IsString()
  @MaxLength(1024)
  path: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  line?: number;

  @IsString()
  @MaxLength(1500)
  text: string;
}

/** `POST /api/rooms/:roomId/tasks/:taskId/rework` body. Without comments the reviewer's findings are repaired. */
export class ReworkTaskDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ReviewCommentDto)
  comments?: ReviewCommentDto[];
}

/** `POST /api/rooms/:roomId/tasks/:taskId/reassign` body. */
export class ReassignTaskDto {
  @IsString()
  agentId: string;
}

/** `POST /api/rooms/:roomId/agents/:agentId/run` body. */
export class RunAgentDto {
  @IsString()
  prompt: string;

  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @IsOptional()
  @IsIn(TASK_ROUTE_MODES)
  routeMode?: TaskRouteMode;

  @IsOptional()
  @IsString()
  mandate?: string;

  @IsOptional()
  @IsBoolean()
  isolateWorktree?: boolean;

  @IsOptional()
  @IsBoolean()
  autoWakeLead?: boolean;

  @IsOptional()
  @IsString()
  parentTaskId?: string;
}

/** `POST /api/rooms/:roomId/agents/:agentId/pass-through` body. */
export class PassThroughDto {
  @IsString()
  prompt: string;

  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @IsOptional()
  @IsBoolean()
  isolateWorktree?: boolean;
}

/** `POST /api/rooms/:roomId/agents/:agentId/stop` body. */
export class StopAgentDto {
  @IsOptional()
  @IsString()
  taskId?: string;
}

/** `POST /api/rooms/:roomId/tasks/wait` body (sent by the orchestrator MCP `wait_for_tasks`). */
export class WaitForTasksDto {
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  taskIds?: string[];

  @IsOptional()
  @IsString()
  waiterTaskId?: string;

  @IsOptional()
  @IsNumber()
  timeoutMs?: number;

  @IsOptional()
  @IsIn(['all', 'any'])
  returnWhen?: 'all' | 'any';
}

/** `POST /api/rooms/:roomId/approvals` body (sent by the orchestrator MCP `ask_user`). */
export class RequestApprovalDto {
  @IsOptional()
  @IsString()
  agentId?: string;

  @IsOptional()
  @IsString()
  taskId?: string;

  @IsString()
  question: string;

  @IsOptional()
  @IsBoolean()
  wait?: boolean;

  @IsOptional()
  @IsNumber()
  timeoutMs?: number;
}

/** `POST /api/rooms/:roomId/approvals/:approvalId/wait` body (chunked `ask_user` waits). */
export class WaitApprovalDto {
  @IsOptional()
  @IsNumber()
  timeoutMs?: number;
}

/** `POST /api/rooms/:roomId/approvals/:approvalId/resolve` body. */
export class ResolveApprovalDto {
  @IsIn(APPROVAL_DECISIONS)
  decision: ApprovalDecision;

  @IsOptional()
  @IsString()
  responseText?: string;
}
