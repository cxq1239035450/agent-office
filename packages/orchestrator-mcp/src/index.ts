#!/usr/bin/env node
import { posix } from 'node:path';
import type {
  ApprovalRequest,
  AgentMemorySnapshot,
  DeliverySummary,
  DispatchTaskRequest,
  DispatchTaskResponse,
  EngineStates,
  LessonEntry,
  PeerResponse,
  RoomConfig,
  StartWorkflowRequest,
  TaskLogRecallResult,
  TaskRecord,
  WorkflowRun,
} from '@agent-office/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  createApiClient,
  dispatchAndWait,
  textResult,
  toToolResult,
  waitForApprovalChunked,
  waitForTasksChunked,
  type ToolResult,
} from './api.js';
import { readOrchestratorEnv, type OrchestratorEnv } from './env.js';
import {
  enrichTaskStatusReceipt,
  enrichWaitResult,
  formatTaskPreview,
} from './receipts.js';
import { ORCHESTRATOR_MCP_VERSION } from './version.js';

let env: OrchestratorEnv;
try {
  env = readOrchestratorEnv(process.env);
} catch (err) {
  console.error(
    `[agent-office-orchestrator] Invalid environment: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
}

const {
  roomId: ROOM_ID,
  role: AGENT_ROLE,
  agentId: SELF_AGENT_ID,
  taskId: CURRENT_TASK_ID,
} = env;
const api = createApiClient(env.serverUrl, {
  sessionToken: env.sessionToken,
});
const roomPath = `/api/rooms/${encodeURIComponent(ROOM_ID)}`;
const agentPath = (agentId: string) =>
  `${roomPath}/agents/${encodeURIComponent(agentId)}`;

const ID_MAX = 200;
const TEXT_MAX = 64_000;
const PEER_TEXT_MAX = 8_000;
const id = () => z.string().trim().min(1).max(ID_MAX);

const APPROVAL_DEFAULT_TIMEOUT_SECONDS = 600;
const SYNC_DISPATCH_TIMEOUT_MS = 1_800_000;
/** Cap each single MCP `wait_for_tasks` call safely below Factory's 180 s MCP tool timeout. */
const MAX_SINGLE_WAIT_TOOL_SECONDS = 120;

const server = new McpServer({
  name: 'agent-office-orchestrator',
  version: ORCHESTRATOR_MCP_VERSION,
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

function leadOnly(message: string): ToolResult | undefined {
  return AGENT_ROLE === 'worker' ? textResult(message, true) : undefined;
}

/**
 * Workers may only write their own folder memory; the lead may curate any team member's memory.
 * Returns the effective agent ID or an error result.
 */
function resolveSelfOr(agentId: string | undefined): string | ToolResult {
  const target = agentId ?? SELF_AGENT_ID;
  return (
    target ??
    textResult(
      'No agent identity is configured for this session; pass agentId explicitly.',
      true,
    )
  );
}

function resolveWritableAgent(
  agentId: string | undefined,
): string | ToolResult {
  const target = resolveSelfOr(agentId);
  if (typeof target !== 'string') return target;
  if (target !== SELF_AGENT_ID && AGENT_ROLE !== 'lead') {
    return textResult(
      `Workers can only write their own memory (${SELF_AGENT_ID}); use scope 'shared' for team-wide facts.`,
      true,
    );
  }
  return target;
}

server.tool(
  'list_room_agents',
  'List room agents, responsibilities, CLI providers, the state of each engine (availability, running and queued tasks, parallel limit, cooling after a rate limit, last failure) and a preview of the latest 15 tasks (including worktree branch, review status, changed files summary, and delivery excerpt when available). When several members fit, prefer one whose engine is available and idle. Use check_task_status with a task ID for the full record.',
  {},
  READ_ONLY_LOCAL_TOOL,
  async () => {
    const [room, tasks, engines] = await Promise.all([
      api.request<RoomConfig>('GET', roomPath),
      api.request<TaskRecord[]>('GET', `${roomPath}/tasks?limit=15`),
      api.request<EngineStates>('GET', `${roomPath}/engines`),
    ]);
    if (!room.ok) return toToolResult(room);
    return textResult({
      agents: room.data?.agents ?? [],
      // Older servers have no engine endpoint; the roster is still useful without it.
      ...(engines.ok && engines.data ? { engines: engines.data } : {}),
      recentTasks: tasks.ok ? (tasks.data ?? []).map(formatTaskPreview) : [],
      ...(tasks.ok ? {} : { recentTasksError: tasks.message }),
    });
  },
);

if (AGENT_ROLE === 'lead') {
  const assignment = {
    agentId: id().describe('Target worker agent ID'),
    instruction: z
      .string()
      .trim()
      .min(1)
      .max(TEXT_MAX)
      .describe('Actionable task instruction for the worker'),
    mandate: z
      .string()
      .max(TEXT_MAX)
      .optional()
      .describe(
        'Immutable scope boundary & constraints (e.g., allowed files, prohibited operations, acceptance criteria)',
      ),
    expectedFiles: z
      .array(z.string().trim().min(1).max(260))
      .max(40)
      .optional()
      .describe(
        'Optional files or path globs this worker owns/edits; shared with sibling workers to prevent concurrent edit collisions',
      ),
    verifyCommand: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .optional()
      .describe(
        'Optional verification command the worker should run before delivering and cite in its delivery report',
      ),
    handoffNotes: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .optional()
      .describe(
        'Optional structured handoff notes, decisions, API contracts, or integration constraints for the worker',
      ),
  };

  // Admit the whole plan before creating any tasks. Once submitted, a transport
  // error may be ambiguous, so never replay siblings whose IDs were returned.
  server.tool(
    'delegate_batch',
    'Hive mode: dispatch 2–8 independent assignments to distinct workers in one turn. Use separate expectedFiles for edits. Wait with wait_for_tasks(taskIds) on every returned ID, including partial success. For dependencies use delegate_task with dependsOn instead.',
    { assignments: z.array(z.object(assignment).strict()).min(2).max(8) },
    SAFE_ORCHESTRATOR_WRITE_TOOL,
    async ({ assignments }) => {
      if (!CURRENT_TASK_ID)
        return textResult(
          '批量派单需要当前主管任务 ID，请改用 delegate_task。',
          true,
        );
      const roster = await api.request<RoomConfig>('GET', roomPath);
      if (!roster.ok) return toToolResult(roster);
      const room = roster.data;
      if (room?.leadAgentId !== SELF_AGENT_ID || !Array.isArray(room.agents))
        return textResult('仅当前工作室主管可使用蜂巢派单。', true);
      const workers = new Set(
        room.agents.filter((a) => a.roleType === 'worker').map((a) => a.id),
      );
      const assigned = new Set<string>();
      const files = new Map<string, string>();
      for (const { agentId, expectedFiles } of assignments) {
        if (!workers.has(agentId) || assigned.has(agentId))
          return textResult(`专员不存在或重复：${agentId}。本批未派发。`, true);
        assigned.add(agentId);
        for (const file of expectedFiles ?? []) {
          const key = posix
            .normalize(file.replaceAll('\\', '/'))
            .replace(/\/+$/, '')
            .toLowerCase();
          const owner = files.get(key);
          if (owner && owner !== agentId)
            return textResult(
              `${owner} 与 ${agentId} 重复认领 ${file}。请划分范围或使用依赖。本批未派发。`,
              true,
            );
          files.set(key, agentId);
        }
      }
      const results = await Promise.all(
        assignments.map(
          async ({ agentId, instruction, handoffNotes, ...scope }) => {
            // Git worktree preparation can finish at different times. Give the
            // first worker the plan even before its siblings exist in SQLite.
            const peers = assignments
              .filter((a) => a.agentId !== agentId)
              .map((a) =>
                [
                  a.agentId,
                  a.instruction.slice(0, 100),
                  a.expectedFiles?.join(', ').slice(0, 200),
                ]
                  .filter(Boolean)
                  .join(' · '),
              );
            const body: DispatchTaskRequest = {
              ...scope,
              prompt: instruction,
              routeMode: 'delegated',
              parentTaskId: CURRENT_TASK_ID,
              async: true,
              isolateWorktree: true,
              handoffNotes: [
                handoffNotes,
                '同批分工（仅作协作背景，不重复执行）',
                ...peers,
              ]
                .filter(Boolean)
                .join('\n')
                .slice(0, 4000),
            };
            const result = await api.request<DispatchTaskResponse>(
              'POST',
              `${agentPath(agentId)}/dispatch`,
              body,
            );
            if (!result.ok) return { agentId, error: result.message };
            if (!result.data?.task?.id)
              return {
                agentId,
                error: '未收到任务 ID，请先核对工作室任务记录。',
              };
            return {
              agentId,
              taskId: result.data.task.id,
              status: result.data.task.status,
              queueNotice: result.data.queue?.message,
            };
          },
        ),
      );
      const taskIds = results.flatMap((r) => (r.taskId ? [r.taskId] : []));
      return textResult(
        {
          taskIds,
          results,
          ...(taskIds.length !== results.length
            ? {
                notice:
                  '请等待已受理的任务。未返回 ID 的请求请先核对工作室任务记录，切勿重复整批派发。',
              }
            : {}),
        },
        !taskIds.length,
      );
    },
  );

  server.tool(
    'delegate_task',
    'Assign a scoped task to an isolated worker. Dispatch independent tasks in parallel, passing expectedFiles (to prevent sibling edit collisions), verifyCommand, and handoffNotes when helpful, then call wait_for_tasks with the returned IDs, even for one assignment. For a step that needs earlier results, pass dependsOn with those task IDs: the server starts it after they settle and pass review, and gives the worker their delivery reports, branches, and changed-file stats. The worker also receives the user goal, sibling file-ownership boundaries, and its sibling assignments. A queueNotice in the result means the task will not start right away (worker busy, room limit or dependencies). A different model reviews changes. Clear first-round defects go directly to the original worker for one repair and another review. The lead handles blockers and repeated failures. Do not duplicate QA or repair tasks, edit the main folder or merge changes yourself.',
    {
      ...assignment,
      wait: z
        .boolean()
        .optional()
        .describe(
          'False (default) returns the task record with id immediately. True waits for CLI execution and returns the final task record with its summary and available review (prefer false + wait_for_tasks for long work). Execution completion alone is not acceptance.',
        ),
      isolateWorktree: z
        .boolean()
        .optional()
        .describe(
          'Keep true (default) for all changes so they can be reviewed in an isolated Git worktree.',
        ),
      autoWakeLead: z
        .boolean()
        .optional()
        .describe(
          'Automatically wake the Lead Agent with an Inline Summary callback once this background worker completes (default: false)',
        ),
      dependsOn: z
        .array(id())
        .max(20)
        .optional()
        .describe(
          'Task IDs (from earlier delegate_task results) that must finish and pass review first. Their delivery reports, branches, and diff summaries are added to this task. If one fails, this task is not started.',
        ),
    },
    SAFE_ORCHESTRATOR_WRITE_TOOL,
    async ({
      agentId,
      instruction,
      mandate,
      expectedFiles,
      verifyCommand,
      handoffNotes,
      wait = false,
      isolateWorktree = true,
      autoWakeLead = false,
      dependsOn,
    }) => {
      const denied = leadOnly(
        'Workers cannot recursively delegate tasks. Complete your Mandate or report back to the Router.',
      );
      if (denied) return denied;

      const body: DispatchTaskRequest = {
        prompt: instruction,
        routeMode: 'delegated',
        parentTaskId: CURRENT_TASK_ID,
        mandate,
        async: !wait,
        isolateWorktree,
        autoWakeLead,
        ...(dependsOn?.length ? { dependsOn } : {}),
        ...(expectedFiles?.length ? { expectedFiles } : {}),
        ...(verifyCommand ? { verifyCommand } : {}),
        ...(handoffNotes ? { handoffNotes } : {}),
      };
      if (wait) {
        return toToolResult(
          await dispatchAndWait(
            api,
            {
              dispatch: `${agentPath(agentId)}/dispatch`,
              wait: `${roomPath}/tasks/wait`,
              task: (taskId) =>
                `${roomPath}/tasks/${encodeURIComponent(taskId)}`,
            },
            body,
            {
              waiterTaskId: CURRENT_TASK_ID,
              timeoutMs: SYNC_DISPATCH_TIMEOUT_MS,
            },
          ),
          (data) => (data ? enrichTaskStatusReceipt(data) : data),
        );
      }
      const result = await api.request<DispatchTaskResponse>(
        'POST',
        `${agentPath(agentId)}/dispatch`,
        body,
      );
      // Inline & Spill: return structured task metadata + concise Inline summary + Spill log handle
      return toToolResult(result, (data) =>
        data?.queue
          ? { ...data.task, queueNotice: data.queue.message }
          : (data?.task ?? data),
      );
    },
  );

  const workflowPath = `${roomPath}/workflows`;
  server.tool(
    'start_workflow',
    'Dispatch one durable assignment. Set requireApproval for a human decision before execution. Return the run ID for tracking, including independent review of changes. Do not dispatch duplicate work or QA. On an ambiguous connection failure, inspect workflow history before retrying.',
    {
      prompt: z.string().trim().min(1).max(TEXT_MAX),
      workerId: id().describe('Target specialist from list_room_agents'),
      requireApproval: z.boolean().default(true),
    },
    SAFE_ORCHESTRATOR_WRITE_TOOL,
    async (assignment) => {
      const body: StartWorkflowRequest = {
        ...assignment,
        parentTaskId: CURRENT_TASK_ID,
      };
      return toToolResult(
        await api.request<WorkflowRun>('POST', workflowPath, body),
      );
    },
  );
  server.tool(
    'check_workflow_status',
    'Read the current or final state of a room workflow. A suspended approval is resolved by the user in the office.',
    { runId: id() },
    READ_ONLY_LOCAL_TOOL,
    async ({ runId }) =>
      toToolResult(
        await api.request<WorkflowRun>(
          'GET',
          `${workflowPath}/${encodeURIComponent(runId)}`,
        ),
      ),
  );
}

if (AGENT_ROLE === 'lead')
  server.tool(
    'wait_for_tasks',
    'Wait without polling for delegated tasks, including automatic review and rework. returnWhen="any" returns as soon as one task settles so you can act on it early; then wait again with pendingTaskIds. On timeout wait again only for pendingTaskIds. Inspect each task’s effectiveTaskId, status, report (or summary) and review (issues, checks, evidence). allCompleted means settled, not accepted: for changes require status=completed and review.status=passed for the effective version. Never interpret this as merged.',
    {
      taskIds: z
        .array(id())
        .min(1)
        .max(100)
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
        .describe(
          'Maximum seconds to wait before returning partial progress (default: 120; single calls cap at 120s to avoid MCP client timeouts — if timedOut=true, call wait_for_tasks again with pendingTaskIds)',
        ),
      returnWhen: z
        .enum(['all', 'any'])
        .optional()
        .describe(
          "'all' (default) waits for every task; 'any' returns when at least one settles",
        ),
    },
    READ_ONLY_LOCAL_TOOL,
    async ({ taskIds, timeoutSeconds = MAX_SINGLE_WAIT_TOOL_SECONDS, returnWhen }) => {
      const denied = leadOnly(
        'Workers cannot await delegated tasks; only the Lead Router coordinates worker barriers.',
      );
      if (denied) return denied;

      const boundedSeconds = Math.min(
        timeoutSeconds,
        MAX_SINGLE_WAIT_TOOL_SECONDS,
      );
      return toToolResult(
        await waitForTasksChunked(api, `${roomPath}/tasks/wait`, {
          taskIds,
          waiterTaskId: CURRENT_TASK_ID,
          timeoutMs: boundedSeconds * 1000,
          returnWhen,
        }),
        enrichWaitResult,
      );
    },
  );

if (AGENT_ROLE === 'worker') {
  const peerPath = `${roomPath}/peer`;
  const selfTask = ():
    | { fromTaskId: string; fromAgentId: string }
    | ToolResult =>
    CURRENT_TASK_ID && SELF_AGENT_ID
      ? { fromTaskId: CURRENT_TASK_ID, fromAgentId: SELF_AGENT_ID }
      : textResult(
          'Colleague tools only work inside a task dispatched by Agent Office.',
          true,
        );

  server.tool(
    'ask_colleague',
    'Ask another specialist in this room one read-only question and wait for the answer (up to 120 s). Use it when a colleague owns the knowledge you need, for example an API contract, a convention or where something lives. The colleague cannot change files. At most 2 colleague requests per task, one level only. If no answer arrives, decide yourself and list the open question in your delivery report. See list_room_agents for agent IDs.',
    {
      agentId: id().describe('ID of the specialist to ask (not the lead)'),
      question: z
        .string()
        .trim()
        .min(1)
        .max(PEER_TEXT_MAX)
        .describe('One specific question, with the file or decision it is about'),
    },
    SAFE_ORCHESTRATOR_WRITE_TOOL,
    async ({ agentId, question }) => {
      const self = selfTask();
      if ('content' in self) return self;
      const asked = await api.request<PeerResponse>('POST', peerPath, {
        kind: 'consult',
        ...self,
        toAgentId: agentId,
        prompt: question,
      });
      const taskId = asked.ok ? asked.data?.task?.id : undefined;
      if (!asked.ok || !taskId) return toToolResult(asked);
      const waited = await waitForTasksChunked(api, `${roomPath}/tasks/wait`, {
        taskIds: [taskId],
        waiterTaskId: self.fromTaskId,
        timeoutMs: MAX_SINGLE_WAIT_TOOL_SECONDS * 1000,
      });
      if (!waited.ok) return toToolResult(waited);
      const reply = waited.data?.tasks?.find((t) => t.id === taskId);
      if (waited.data?.allCompleted && reply) {
        const answered = reply.status === 'completed';
        return textResult({
          status: answered ? 'answered' : 'unavailable',
          colleague: reply.agentName,
          ...(answered
            ? { answer: reply.report ?? reply.summary ?? '' }
            : {
                reason: reply.error ?? reply.summary ?? reply.status,
                note: 'No answer. Decide yourself and list the open question in your delivery report.',
              }),
        });
      }
      // Nobody will read a late answer, so free the colleague.
      await api.request(
        'POST',
        `${peerPath}/${encodeURIComponent(taskId)}/cancel`,
        { fromTaskId: self.fromTaskId },
      );
      return textResult({
        status: 'timeout',
        colleague: asked.data?.task?.agentName,
        note: `No answer within ${MAX_SINGLE_WAIT_TOOL_SECONDS} s; the question was withdrawn. Decide yourself and list the open question in your delivery report.`,
      });
    },
  );

  server.tool(
    'handoff_to_colleague',
    'Hand a self-contained piece of work to another specialist in this room and continue with your own part; do not wait for it. The colleague works in their own Git worktree, their changes are reviewed independently, and the lead reports all results to the user. Use it for work outside your role, not to split your own assignment. At most 2 colleague requests per task, one level only. If the room requires approval the result is status "awaiting_user": continue and note it in your delivery report.',
    {
      agentId: id().describe('ID of the specialist who takes the work'),
      instruction: z
        .string()
        .trim()
        .min(1)
        .max(PEER_TEXT_MAX)
        .describe('What to do and how to tell it is done'),
      expectedFiles: z
        .array(z.string().trim().min(1).max(260))
        .max(40)
        .optional()
        .describe('Paths or globs the colleague owns, so you do not edit them'),
      verifyCommand: z
        .string()
        .trim()
        .max(1000)
        .optional()
        .describe('Command the colleague should run before delivering'),
      handoffNotes: z
        .string()
        .trim()
        .max(4000)
        .optional()
        .describe('Decisions and context the colleague needs'),
    },
    SAFE_ORCHESTRATOR_WRITE_TOOL,
    async ({ agentId, instruction, expectedFiles, verifyCommand, handoffNotes }) => {
      const self = selfTask();
      if ('content' in self) return self;
      return toToolResult(
        await api.request<PeerResponse>('POST', peerPath, {
          kind: 'handoff',
          ...self,
          toAgentId: agentId,
          prompt: instruction,
          expectedFiles,
          verifyCommand,
          handoffNotes,
        }),
        (data) =>
          data && {
            status: data.status,
            ...(data.task
              ? { taskId: data.task.id, colleague: data.task.agentName }
              : {}),
            ...(data.approvalId ? { approvalId: data.approvalId } : {}),
            ...(data.queue ? { queueNotice: data.queue.message } : {}),
            message: data.message,
          },
      );
    },
  );
}

server.tool(
  'check_task_status',
  'Inspect a task record or list concise recent previews. With taskId and view="delivery", retrieve the same bounded assignment summary as the user, with latest attempts, reported results, observed files, checks and independent verdicts. Settled includes failures. CLI completion alone does not establish that changes passed review.' +
    (AGENT_ROLE === 'lead' ? ' Use wait_for_tasks instead of polling.' : ''),
  {
    taskId: id()
      .optional()
      .describe(
        'Task ID, for example from list_room_agents (omit to list concise previews of recent tasks)',
      ),
    view: z
      .enum(['record', 'delivery'])
      .optional()
      .describe(
        'Default record. Use delivery for the overall result of one goal after reconnecting.',
      ),
  },
  READ_ONLY_LOCAL_TOOL,
  async ({ taskId, view }) => {
    if (view === 'delivery') {
      if (!taskId) return textResult('查看交付摘要需要 taskId。', true);
      return toToolResult(
        await api.request<DeliverySummary>(
          'GET',
          `${roomPath}/tasks/${encodeURIComponent(taskId)}/delivery`,
        ),
      );
    }
    return taskId
      ? toToolResult(
          await api.request<TaskRecord>(
            'GET',
            `${roomPath}/tasks/${encodeURIComponent(taskId)}`,
          ),
          (data) => (data ? enrichTaskStatusReceipt(data) : data),
        )
      : toToolResult(
          await api.request<TaskRecord[]>('GET', `${roomPath}/tasks?limit=20`),
          (list) => (Array.isArray(list) ? list.map(formatTaskPreview) : list),
        );
  },
);

server.tool(
  'recall_task_log',
  'Chain of Recall: selectively read line slices or grep matches from a worker task spilled log file (.agent-office/runs/<taskId>.log) without flooding context.',
  {
    taskId: id().describe('Task ID whose spilled log should be inspected'),
    offsetLines: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('0-based starting line offset'),
    limitLines: z
      .number()
      .int()
      .min(1)
      .max(300)
      .optional()
      .describe('Max lines to return (default 80)'),
    grep: z
      .string()
      .max(500)
      .optional()
      .describe(
        'Optional case-insensitive keyword filter to locate specific errors or outputs',
      ),
  },
  READ_ONLY_LOCAL_TOOL,
  async ({ taskId, offsetLines, limitLines, grep }) => {
    const qs = new URLSearchParams();
    if (offsetLines !== undefined) qs.set('offset', String(offsetLines));
    if (limitLines !== undefined) qs.set('limit', String(limitLines));
    if (grep) qs.set('grep', grep);
    const query = qs.toString();
    return toToolResult(
      await api.request<TaskLogRecallResult>(
        'GET',
        `${roomPath}/tasks/${encodeURIComponent(taskId)}/log${query ? `?${query}` : ''}`,
      ),
    );
  },
);

server.tool(
  'ask_user',
  'Raise an interactive human approval / clarification bubble in the 2D Office and wait for the user decision (approved / rejected + comment). If nobody answers in time the result is status "expired": that is not a rejection. Do not perform the action that needed confirmation, finish the unaffected work and list the open question in your delivery report.',
  {
    question: z
      .string()
      .trim()
      .min(1)
      .max(TEXT_MAX)
      .describe(
        'Question, Mandate boundary check, or high-risk action requiring human approval',
      ),
    agentId: id()
      .optional()
      .describe(
        'Optional agent ID raising the request (defaults to AGENT_OFFICE_AGENT_ID)',
      ),
    wait: z
      .boolean()
      .optional()
      .describe('Wait for human resolution before returning (default: true)'),
    timeoutSeconds: z
      .number()
      .int()
      .min(30)
      .max(1800)
      .optional()
      .describe(
        `Seconds the user has to answer before the request expires (default: ${APPROVAL_DEFAULT_TIMEOUT_SECONDS})`,
      ),
  },
  SAFE_ORCHESTRATOR_WRITE_TOOL,
  async ({
    question,
    agentId,
    wait = true,
    timeoutSeconds = APPROVAL_DEFAULT_TIMEOUT_SECONDS,
  }) => {
    const created = await api.request<ApprovalRequest>(
      'POST',
      `${roomPath}/approvals`,
      {
        agentId: agentId ?? SELF_AGENT_ID,
        taskId: CURRENT_TASK_ID,
        question,
        wait: false,
        timeoutMs: timeoutSeconds * 1000,
      },
    );
    if (!created.ok || !wait || !created.data?.id) return toToolResult(created);
    return toToolResult(
      await waitForApprovalChunked(
        api,
        `${roomPath}/approvals/${encodeURIComponent(created.data.id)}/wait`,
        timeoutSeconds * 1000,
      ),
    );
  },
);

server.tool(
  'read_memory',
  'Read workspace shared memory (shared.md) and your own folder-stored long-term memory (memory.md, playbook.md).',
  {
    agentId: id()
      .optional()
      .describe(
        'Agent whose memory to read (defaults to your own AGENT_OFFICE_AGENT_ID)',
      ),
  },
  READ_ONLY_LOCAL_TOOL,
  async ({ agentId }) => {
    const target = resolveSelfOr(agentId);
    if (typeof target !== 'string') return target;
    return toToolResult(
      await api.request<AgentMemorySnapshot>(
        'GET',
        `${agentPath(target)}/memory`,
      ),
    );
  },
);

server.tool(
  'record_memory',
  'Persist a newly discovered project architecture fact, baseline metric, user preference, or pitfall lesson directly into your folder memory (.agent-office/agents/<agentId>/memory.md) or workspace shared memory (.agent-office/memory/shared.md).',
  {
    content: z
      .string()
      .trim()
      .min(1)
      .max(8_000)
      .describe(
        'Concise, reusable fact, baseline, or pitfall lesson to remember across future tasks',
      ),
    scope: z
      .enum(['self', 'shared'])
      .optional()
      .describe(
        "'self' writes to your personal memory.md; 'shared' writes to workspace shared.md (default: 'self')",
      ),
    kind: z
      .enum(['insight', 'pitfall', 'feedback'])
      .optional()
      .describe('Type of memory entry (default: insight)'),
    section: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe('Optional markdown heading to file under'),
    agentId: id()
      .optional()
      .describe(
        'Target agent ID (defaults to your own; only the room lead may write another agent memory)',
      ),
  },
  SAFE_ORCHESTRATOR_WRITE_TOOL,
  async ({ content, scope = 'self', kind = 'insight', section, agentId }) => {
    const target = resolveWritableAgent(agentId);
    if (typeof target !== 'string') return target;
    return toToolResult(
      await api.request('POST', `${agentPath(target)}/memory/record`, {
        scope,
        kind,
        section,
        content,
        taskId: CURRENT_TASK_ID,
      }),
    );
  },
);

server.tool(
  'evolve_playbook',
  'Self-optimize your execution workflow by appending an improved SOP rule or verification check into your personal playbook (.agent-office/agents/<agentId>/playbook.md).',
  {
    rule: z
      .string()
      .trim()
      .min(1)
      .max(4_000)
      .describe(
        'Actionable workflow rule or verification step to follow on future tasks',
      ),
    reason: z
      .string()
      .max(4_000)
      .optional()
      .describe('Why this rule improves accuracy, speed, or avoids a mistake'),
    agentId: id()
      .optional()
      .describe(
        'Target agent ID (defaults to your own; only the room lead may edit another agent playbook)',
      ),
  },
  SAFE_ORCHESTRATOR_WRITE_TOOL,
  async ({ rule, reason, agentId }) => {
    const target = resolveWritableAgent(agentId);
    if (typeof target !== 'string') return target;
    return toToolResult(
      await api.request('POST', `${agentPath(target)}/memory/playbook`, {
        rule,
        reason,
        taskId: CURRENT_TASK_ID,
      }),
    );
  },
);

server.tool(
  'recall_lessons',
  'Search structured historical lessons (lessons.jsonl) distilled from prior runs across yourself or the entire studio team.',
  {
    keyword: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe('Optional keyword filter'),
    allAgents: z
      .boolean()
      .optional()
      .describe('Search across all agents in this room (default: false)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe('Maximum lessons to return (default: 15)'),
    agentId: id()
      .optional()
      .describe(
        'Agent whose lessons to search (defaults to your own; ignored when allAgents is true)',
      ),
  },
  READ_ONLY_LOCAL_TOOL,
  async ({ keyword, allAgents = false, limit = 15, agentId }) => {
    const qs = new URLSearchParams();
    if (keyword) qs.set('keyword', keyword);
    if (allAgents) qs.set('all', 'true');
    qs.set('limit', String(limit));
    const target = resolveSelfOr(agentId);
    if (typeof target !== 'string') return target;
    return toToolResult(
      await api.request<LessonEntry[]>(
        'GET',
        `${agentPath(target)}/memory/lessons?${qs.toString()}`,
      ),
    );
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
