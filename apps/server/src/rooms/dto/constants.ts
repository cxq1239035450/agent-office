import type {
  ApprovalPolicy,
  CliProvider,
  LessonEntry,
  McpServerConfig,
  RoomConfig,
  TaskRouteMode,
} from '@agent-office/shared';

/**
 * Runtime mirrors of `@agent-office/shared` string unions (the shared package ships types only).
 * The `satisfies` + exhaustiveness checks below fail compilation if a union member is added there
 * without updating the list here.
 */
export const APPROVAL_POLICIES = [
  'ask',
  'auto',
  'full_access',
] as const satisfies readonly ApprovalPolicy[];
import {
  CLI_PROVIDERS,
  CLOSING_SUMMARY_POLICIES,
  PEER_KINDS,
} from '@agent-office/shared';
export { CLI_PROVIDERS, CLOSING_SUMMARY_POLICIES, PEER_KINDS };
export const ROOM_THEMES = [
  'modern',
  'retro',
  'studio',
] as const satisfies readonly RoomConfig['theme'][];
export const TASK_ROUTE_MODES = [
  'router',
  'pass_through',
  'delegated',
] as const satisfies readonly TaskRouteMode[];
export const MCP_TRANSPORTS = [
  'stdio',
  'http',
  'sse',
] as const satisfies readonly McpServerConfig['transport'][];
export const LESSON_KINDS = [
  'insight',
  'playbook',
  'pitfall',
  'feedback',
] as const satisfies readonly LessonEntry['kind'][];
export const MEMORY_SCOPES = ['self', 'shared'] as const;
export const APPROVAL_DECISIONS = ['approved', 'rejected'] as const;

type AssertExhaustive<Union, Listed> = [Exclude<Union, Listed>] extends [never]
  ? true
  : never;
const exhaustive: [
  AssertExhaustive<ApprovalPolicy, (typeof APPROVAL_POLICIES)[number]>,
  AssertExhaustive<CliProvider, (typeof CLI_PROVIDERS)[number]>,
  AssertExhaustive<RoomConfig['theme'], (typeof ROOM_THEMES)[number]>,
  AssertExhaustive<TaskRouteMode, (typeof TASK_ROUTE_MODES)[number]>,
  AssertExhaustive<
    McpServerConfig['transport'],
    (typeof MCP_TRANSPORTS)[number]
  >,
  AssertExhaustive<LessonEntry['kind'], (typeof LESSON_KINDS)[number]>,
] = [true, true, true, true, true, true];
void exhaustive;

export function isCliProvider(value: unknown): value is CliProvider {
  return (
    typeof value === 'string' &&
    (CLI_PROVIDERS as readonly string[]).includes(value)
  );
}

/**
 * Skill ids become folder names under `<room>/.agents/skills/`, so they must be a single safe path
 * segment: no separators, no `..`, no leading dot or dash.
 */
export const SKILL_ID_PATTERN = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeSkillId(value: unknown): value is string {
  return typeof value === 'string' && SKILL_ID_PATTERN.test(value);
}

/** MCP server names: used as JSON keys, TOML table keys (after sanitising) and URL path segments. */
export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
