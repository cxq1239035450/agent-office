#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const SERVER_URL =
  process.env.AGENT_OFFICE_SERVER_URL ?? 'http://127.0.0.1:3001';
const SESSION_TOKEN = process.env.AGENT_OFFICE_SESSION_TOKEN ?? '';
const ROOM_ID = process.env.AGENT_OFFICE_ROOM_ID ?? '';
const AGENT_ROLE = process.env.AGENT_OFFICE_ROLE ?? process.env.AGENT_OFFICE_CONFIG_ROLE ?? 'lead';
const DEFAULT_AGENT_ID = process.env.AGENT_OFFICE_AGENT_ID ?? process.env.AGENT_OFFICE_CONFIG_AGENT_ID ?? 'lead';
const CURRENT_TASK_ID = process.env.AGENT_OFFICE_TASK_ID ?? undefined;

function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {
    ...(SESSION_TOKEN ? { 'X-Agent-Office-Token': SESSION_TOKEN } : {}),
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  return fetch(url, { ...init, headers });
}

const server = new McpServer({
  name: 'agent-office-orchestrator',
  version: '0.3.0',
});

const READ_ONLY_LOCAL_TOOL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const SAFE_ORCHESTRATOR_WRITE_TOOL = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

server.tool(
  'list_room_agents',
  'List all agents in the current workspace room along with their responsibilities, CLI providers, and active task states.',
  {},
  READ_ONLY_LOCAL_TOOL,
  async () => {
    const [roomRes, tasksRes] = await Promise.all([
      apiFetch(`${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}`),
      apiFetch(`${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/tasks?limit=15`),
    ]);
    if (!roomRes.ok) {
      return {
        content: [
          { type: 'text', text: `Failed to fetch room agents: ${roomRes.status}` },
        ],
        isError: true,
      };
    }
    const room = (await roomRes.json()) as { agents?: unknown[] };
    const recentTasks = tasksRes.ok ? await tasksRes.json() : [];
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              agents: room.agents ?? [],
              recentTasks,
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.tool(
  'delegate_task',
  'Assign a scoped task to an isolated worker. Dispatch independent tasks in parallel, then call wait_for_tasks with the returned ids, even for a single assignment. Worktree changes trigger independent review by a different model and at most one automatic rework and re-review. Do not duplicate QA, edit the main folder or merge changes yourself.',
  {
    agentId: z.string().describe('Target worker agent ID'),
    instruction: z.string().describe('Actionable task instruction for the worker'),
    mandate: z
      .string()
      .optional()
      .describe(
        'Immutable scope boundary & constraints (e.g., allowed files, prohibited operations, acceptance criteria)',
      ),
    wait: z
      .boolean()
      .optional()
      .describe(
        'False (default) returns the task record with id immediately. True waits for CLI execution and returns its summary and available review. Execution completion alone is not acceptance.',
      ),
    isolateWorktree: z
      .boolean()
      .optional()
      .describe('Keep true (default) for all changes so they can be reviewed in an isolated Git worktree.'),
    autoWakeLead: z
      .boolean()
      .optional()
      .describe(
        'Automatically wake the Lead Agent with an Inline Summary callback once this background worker completes (default: false)',
      ),
  },
  SAFE_ORCHESTRATOR_WRITE_TOOL,
  async ({
    agentId,
    instruction,
    mandate,
    wait = false,
    isolateWorktree = true,
    autoWakeLead = false,
  }) => {
    if (AGENT_ROLE === 'worker') {
      return {
        content: [
          {
            type: 'text',
            text: 'Workers cannot recursively delegate tasks. Complete your Mandate or report back to the Router.',
          },
        ],
        isError: true,
      };
    }

    const res = await apiFetch(
      `${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/agents/${encodeURIComponent(agentId)}/dispatch`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: instruction,
          routeMode: 'delegated',
          parentTaskId: CURRENT_TASK_ID,
          mandate,
          async: !wait,
          isolateWorktree,
          autoWakeLead,
        }),
      },
    );

    const data = (await res.json()) as {
      task?: Record<string, unknown>;
      message?: string;
    };
    if (!res.ok) {
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        isError: true,
      };
    }

    // Inline & Spill: return structured task metadata + concise Inline summary + Spill log handle
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(data.task ?? data, null, 2),
        },
      ],
    };
  },
);

if (AGENT_ROLE === 'lead') {
  const workflowUrl = `${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/workflows`;
  server.tool(
    'start_workflow',
    'Dispatch one durable assignment. Set requireApproval for a human decision before execution. Return the run ID for tracking, including independent review of changes. Do not dispatch duplicate work or QA. On an ambiguous connection failure, inspect workflow history before retrying.',
    {
      prompt: z.string().trim().min(1),
      workerId: z.string().trim().min(1).describe('Target specialist from list_room_agents'),
      requireApproval: z.boolean().default(true),
    },
    SAFE_ORCHESTRATOR_WRITE_TOOL,
    async (assignment) => {
      const response = await apiFetch(workflowUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...assignment, parentTaskId: CURRENT_TASK_ID }),
      });
      return { content: [{ type: 'text', text: await response.text() }], isError: !response.ok };
    },
  );
  server.tool(
    'check_workflow_status',
    'Read the current or final state of a room workflow. A suspended approval is resolved by the user in the office.',
    { runId: z.string().trim().min(1) },
    READ_ONLY_LOCAL_TOOL,
    async ({ runId }) => {
      const response = await apiFetch(`${workflowUrl}/${encodeURIComponent(runId)}`);
      return { content: [{ type: 'text', text: await response.text() }], isError: !response.ok };
    },
  );
}

server.tool(
  'wait_for_tasks',
  'Wait without polling for all delegated tasks, including automatic review and rework. On timeout wait again only for pending ids. Inspect each task’s effectiveTaskId, status, summary and review (issues, checks, evidence). allCompleted means settled, not accepted: for changes require status=completed and review.status=passed for the effective version. Never interpret this as merged.',
  {
    taskIds: z
      .array(z.string())
      .min(1)
      .optional()
      .describe(
        'List of delegated worker taskIds to await (if omitted, awaits all child tasks delegated by the current Lead task)',
      ),
    timeoutSeconds: z
      .number()
      .int()
      .min(5)
      .max(1800)
      .optional()
      .describe('Maximum seconds to wait before returning partial progress (default: 900)'),
  },
  READ_ONLY_LOCAL_TOOL,
  async ({ taskIds, timeoutSeconds = 900 }) => {
    if (AGENT_ROLE === 'worker') {
      return {
        content: [
          {
            type: 'text',
            text: 'Workers cannot await delegated tasks; only the Lead Router coordinates worker barriers.',
          },
        ],
        isError: true,
      };
    }

    const res = await apiFetch(
      `${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/tasks/wait`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskIds,
          waiterTaskId: CURRENT_TASK_ID,
          timeoutMs: timeoutSeconds * 1000,
        }),
        signal: AbortSignal.timeout((timeoutSeconds + 15) * 1000),
      },
    );
    const data = await res.json();
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      isError: !res.ok,
    };
  },
);

server.tool(
  'check_task_status',
  'Inspect a task record, including status, summary and review when available, or list recent tasks. For a superseded version follow review.reworkTaskId. CLI completion alone does not establish that changes passed review. Use wait_for_tasks instead of polling.',
  {
    taskId: z
      .string()
      .optional()
      .describe('Task ID returned by delegate_task (omit to list recent tasks)'),
  },
  READ_ONLY_LOCAL_TOOL,
  async ({ taskId }) => {
    const url = taskId
      ? `${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/tasks/${encodeURIComponent(taskId)}`
      : `${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/tasks?limit=20`;
    const res = await apiFetch(url);
    const data = await res.json();
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      isError: !res.ok,
    };
  },
);

server.tool(
  'recall_task_log',
  'Chain of Recall: selectively read line slices or grep matches from a worker task spilled log file (.agent-office/runs/<taskId>.log) without flooding context.',
  {
    taskId: z.string().describe('Task ID whose spilled log should be inspected'),
    offsetLines: z.number().int().min(0).optional().describe('0-based starting line offset'),
    limitLines: z
      .number()
      .int()
      .min(1)
      .max(300)
      .optional()
      .describe('Max lines to return (default 80)'),
    grep: z
      .string()
      .optional()
      .describe('Optional case-insensitive keyword filter to locate specific errors or outputs'),
  },
  READ_ONLY_LOCAL_TOOL,
  async ({ taskId, offsetLines, limitLines, grep }) => {
    const qs = new URLSearchParams();
    if (offsetLines !== undefined) qs.set('offset', String(offsetLines));
    if (limitLines !== undefined) qs.set('limit', String(limitLines));
    if (grep) qs.set('grep', grep);
    const query = qs.toString();
    const res = await apiFetch(
      `${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/tasks/${encodeURIComponent(taskId)}/log${query ? `?${query}` : ''}`,
    );
    const data = await res.json();
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      isError: !res.ok,
    };
  },
);

server.tool(
  'ask_user',
  'Raise an interactive human approval / clarification bubble in the 2D Office and wait for the user decision (approved / rejected + comment).',
  {
    question: z
      .string()
      .describe('Question, Mandate boundary check, or high-risk action requiring human approval'),
    agentId: z
      .string()
      .optional()
      .describe('Optional agent ID raising the request (defaults to room lead)'),
    wait: z
      .boolean()
      .optional()
      .describe('Wait for human resolution before returning (default: true)'),
  },
  SAFE_ORCHESTRATOR_WRITE_TOOL,
  async ({ question, agentId, wait = true }) => {
    const res = await apiFetch(
      `${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/approvals`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId,
          taskId: CURRENT_TASK_ID,
          question,
          wait,
        }),
      },
    );
    const data = await res.json();
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      isError: !res.ok,
    };
  },
);

server.tool(
  'read_memory',
  'Read workspace shared memory (shared.md) and your own folder-stored long-term memory (memory.md, playbook.md).',
  {
    agentId: z
      .string()
      .optional()
      .describe('Your agent ID (defaults to AGENT_OFFICE_AGENT_ID)'),
  },
  READ_ONLY_LOCAL_TOOL,
  async ({ agentId }) => {
    const targetId = agentId || DEFAULT_AGENT_ID;
    const res = await apiFetch(
      `${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/agents/${encodeURIComponent(targetId)}/memory`,
    );
    const data = await res.json();
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      isError: !res.ok,
    };
  },
);

server.tool(
  'record_memory',
  'Persist a newly discovered project architecture fact, baseline metric, user preference, or pitfall lesson directly into your folder memory (.agent-office/agents/<agentId>/memory.md) or workspace shared memory (.agent-office/memory/shared.md).',
  {
    content: z
      .string()
      .describe('Concise, reusable fact, baseline, or pitfall lesson to remember across future tasks'),
    scope: z
      .enum(['self', 'shared'])
      .optional()
      .describe("'self' writes to your personal memory.md; 'shared' writes to workspace shared.md (default: 'self')"),
    kind: z
      .enum(['insight', 'pitfall', 'feedback'])
      .optional()
      .describe('Type of memory entry (default: insight)'),
    section: z
      .string()
      .optional()
      .describe('Optional markdown heading to file under'),
    agentId: z
      .string()
      .optional()
      .describe('Your agent ID (defaults to AGENT_OFFICE_AGENT_ID)'),
  },
  SAFE_ORCHESTRATOR_WRITE_TOOL,
  async ({ content, scope = 'self', kind = 'insight', section, agentId }) => {
    const targetId = agentId || DEFAULT_AGENT_ID;
    const res = await apiFetch(
      `${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/agents/${encodeURIComponent(targetId)}/memory/record`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope,
          kind,
          section,
          content,
          taskId: CURRENT_TASK_ID,
        }),
      },
    );
    const data = await res.json();
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      isError: !res.ok,
    };
  },
);

server.tool(
  'evolve_playbook',
  'Self-optimize your execution workflow by appending an improved SOP rule or verification check into your personal playbook (.agent-office/agents/<agentId>/playbook.md).',
  {
    rule: z
      .string()
      .describe('Actionable workflow rule or verification step to follow on future tasks'),
    reason: z
      .string()
      .optional()
      .describe('Why this rule improves accuracy, speed, or avoids a mistake'),
    agentId: z
      .string()
      .optional()
      .describe('Your agent ID (defaults to AGENT_OFFICE_AGENT_ID)'),
  },
  SAFE_ORCHESTRATOR_WRITE_TOOL,
  async ({ rule, reason, agentId }) => {
    const targetId = agentId || DEFAULT_AGENT_ID;
    const res = await apiFetch(
      `${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/agents/${encodeURIComponent(targetId)}/memory/playbook`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rule,
          reason,
          taskId: CURRENT_TASK_ID,
        }),
      },
    );
    const data = await res.json();
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      isError: !res.ok,
    };
  },
);

server.tool(
  'recall_lessons',
  'Search structured historical lessons (lessons.jsonl) distilled from prior runs across yourself or the entire studio team.',
  {
    keyword: z
      .string()
      .optional()
      .describe('Optional keyword filter'),
    allAgents: z
      .boolean()
      .optional()
      .describe('Search across all agents in this room (default: false)'),
    limit: z.number().int().min(1).max(50).optional(),
    agentId: z.string().optional(),
  },
  READ_ONLY_LOCAL_TOOL,
  async ({ keyword, allAgents = false, limit = 15, agentId }) => {
    const targetId = agentId || DEFAULT_AGENT_ID;
    const qs = new URLSearchParams();
    if (keyword) qs.set('keyword', keyword);
    if (allAgents) qs.set('all', 'true');
    if (limit) qs.set('limit', String(limit));
    const res = await apiFetch(
      `${SERVER_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/agents/${encodeURIComponent(targetId)}/memory/lessons?${qs.toString()}`,
    );
    const data = await res.json();
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      isError: !res.ok,
    };
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('Failed to start orchestrator MCP server:', err);
  process.exit(1);
});
