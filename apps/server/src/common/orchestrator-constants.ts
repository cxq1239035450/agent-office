import { resolve } from 'node:path';

/** MCP server key used for the built-in orchestrator in every managed config and CLI override. */
export const ORCHESTRATOR_SERVER_NAME = 'agent-office-orchestrator';

/**
 * Orchestrator MCP tools that CLIs may call without an interactive approval prompt.
 * Shared by `.codex/config.toml` sync and the per-run `codex exec -c` overrides so both stay identical.
 */
export const ORCHESTRATOR_AUTO_APPROVED_TOOLS = [
  'list_room_agents',
  'delegate_task',
  'wait_for_tasks',
  'check_task_status',
  'recall_task_log',
  'ask_user',
  'read_memory',
  'record_memory',
  'evolve_playbook',
  'recall_lessons',
] as const;

/**
 * Entry script of `@agent-office/orchestrator-mcp`. The desktop bundle sets
 * `AGENT_OFFICE_ORCHESTRATOR_SCRIPT`; otherwise the path is resolved from `apps/server/dist/<dir>/`,
 * which is the same depth for every server module that imports this helper.
 */
export function resolveOrchestratorEntryScript(): string {
  return (
    process.env.AGENT_OFFICE_ORCHESTRATOR_SCRIPT ??
    resolve(
      __dirname,
      '..',
      '..',
      '..',
      '..',
      'packages',
      'orchestrator-mcp',
      'dist',
      'index.js',
    )
  );
}

/** Loopback URL the orchestrator MCP child uses to reach this server's REST API. */
export function resolveOrchestratorServerUrl(): string {
  return (
    process.env.AGENT_OFFICE_SERVER_URL ??
    `http://127.0.0.1:${process.env.PORT ?? 3001}`
  );
}
