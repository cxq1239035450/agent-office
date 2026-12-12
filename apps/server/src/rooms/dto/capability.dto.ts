import {
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
} from 'class-validator';
import type { McpServerConfig } from '@agent-office/shared';
import { MCP_TRANSPORTS } from './constants';

/** `POST /api/rooms/:roomId/skills` body; the id is normalised and re-checked by the service. */
export class UpsertSkillDto {
  @IsString()
  id: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsString()
  content: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

/**
 * `POST /api/rooms/:roomId/mcp` body. Env keys/values, the name pattern and section-key collisions
 * are checked in `RoomsService.upsertMcpServer` so direct service callers get the same guarantees.
 */
export class McpServerDto {
  @IsString()
  name: string;

  @IsIn(MCP_TRANSPORTS)
  transport: McpServerConfig['transport'];

  @IsOptional()
  @IsString()
  command?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  args?: string[];

  @IsOptional()
  @IsObject()
  env?: Record<string, string>;

  @IsOptional()
  @IsString()
  url?: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

/** `PATCH` toggle body for skills and MCP servers. */
export class ToggleEnabledDto {
  @IsBoolean()
  enabled: boolean;
}
