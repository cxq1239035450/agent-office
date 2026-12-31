import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import type {
  ApprovalPolicy,
  CliProvider,
  ClosingSummaryPolicy,
  QuickPromptPreset,
  RoomConfig,
} from '@agent-office/shared';
import {
  APPROVAL_POLICIES,
  CLI_PROVIDERS,
  CLOSING_SUMMARY_POLICIES,
  ROOM_THEMES,
} from './constants';

export class QuickPromptPresetDto implements QuickPromptPreset {
  @IsString()
  id: string;

  @IsString()
  label: string;

  @IsString()
  prompt: string;

  @IsOptional()
  @IsString()
  target?: string;
}

/** `POST /api/rooms` body. */
export class CreateRoomDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsNotEmpty()
  folderPath: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  previewUrl?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuickPromptPresetDto)
  quickPrompts?: QuickPromptPresetDto[];

  @IsOptional()
  @IsIn(CLI_PROVIDERS)
  leadProvider?: CliProvider;

  @IsOptional()
  @IsString()
  leadModel?: string;

  /** Validated against the lead provider's allowlist by the service. */
  @IsOptional()
  @IsString()
  leadReasoningEffort?: string;

  @IsOptional()
  @IsIn(ROOM_THEMES)
  theme?: RoomConfig['theme'];
}

/** `PATCH /api/rooms/:roomId` body. */
export class UpdateRoomDto {
  /** Local opt-in; the grant is stored outside the project so a checked-out room.json cannot enable it. */
  @IsOptional()
  @IsBoolean()
  projectEnvironment?: boolean;

  /** Workspace operation approval policy; `full_access` requires an explicit local grant. */
  @IsOptional()
  @IsIn(APPROVAL_POLICIES)
  approvalPolicy?: ApprovalPolicy;

  /** `always`: the lead also summarises work one specialist finished alone. */
  @IsOptional()
  @IsIn(CLOSING_SUMMARY_POLICIES)
  closingSummary?: ClosingSummaryPolicy;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  previewUrl?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuickPromptPresetDto)
  quickPrompts?: QuickPromptPresetDto[];

  @IsOptional()
  @IsIn(ROOM_THEMES)
  theme?: RoomConfig['theme'];
}

/** `POST /api/rooms/presets/standalone-site` body; `folderPath` is required by the service. */
export class CreateStandaloneStudioDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  folderPath?: string;

  @IsOptional()
  @IsString()
  previewUrl?: string;

  @IsOptional()
  @IsBoolean()
  overwriteMemory?: boolean;
}
