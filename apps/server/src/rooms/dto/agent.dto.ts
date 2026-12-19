import {
  IsArray,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
} from 'class-validator';
import type { CliProvider } from '@agent-office/shared';
import { CLI_PROVIDERS, SKILL_ID_PATTERN } from './constants';

/** `POST /api/rooms/:roomId/agents` body. */
export class AddAgentDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsOptional()
  @IsString()
  title?: string;

  @IsIn(CLI_PROVIDERS)
  provider: CliProvider;

  @IsOptional()
  @IsString()
  model?: string;

  /** An empty string clears the override; levels are validated per provider and model by the service. */
  @IsOptional()
  @IsString()
  reasoningEffort?: string;

  @IsOptional()
  @IsString()
  instructions?: string;

  @IsOptional()
  @IsString()
  sprite?: string;

  @IsOptional()
  @IsArray()
  @Matches(SKILL_ID_PATTERN, { each: true })
  skills?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mcpServers?: string[];
}

/** `PATCH /api/rooms/:roomId/agents/:agentId` body; an empty `model` clears the override. */
export class UpdateAgentDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsIn(CLI_PROVIDERS)
  provider?: CliProvider;

  @IsOptional()
  @IsString()
  model?: string;

  /** An empty string clears the override; levels are validated per provider and model by the service. */
  @IsOptional()
  @IsString()
  reasoningEffort?: string;

  @IsOptional()
  @IsString()
  instructions?: string;

  @IsOptional()
  @IsString()
  sprite?: string;

  @IsOptional()
  @IsArray()
  @Matches(SKILL_ID_PATTERN, { each: true })
  skills?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mcpServers?: string[];
}
