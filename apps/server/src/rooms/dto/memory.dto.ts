import { IsIn, IsOptional, IsString } from 'class-validator';
import type { LessonEntry } from '@agent-office/shared';
import { LESSON_KINDS, MEMORY_SCOPES } from './constants';

/** `PUT /api/rooms/:roomId/agents/:agentId/memory` body. */
export class UpdateAgentMemoryDto {
  @IsOptional()
  @IsString()
  sharedMemory?: string;

  @IsOptional()
  @IsString()
  playbook?: string;

  @IsOptional()
  @IsString()
  memory?: string;
}

/** `POST /api/rooms/:roomId/agents/:agentId/memory/record` body. */
export class RecordMemoryDto {
  @IsOptional()
  @IsIn(MEMORY_SCOPES)
  scope?: 'self' | 'shared';

  @IsOptional()
  @IsString()
  section?: string;

  @IsString()
  content: string;

  @IsOptional()
  @IsString()
  taskId?: string;

  @IsOptional()
  @IsIn(LESSON_KINDS)
  kind?: LessonEntry['kind'];
}

/** `POST /api/rooms/:roomId/agents/:agentId/memory/playbook` body. */
export class EvolvePlaybookDto {
  @IsString()
  rule: string;

  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsString()
  taskId?: string;
}
