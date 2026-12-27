import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  HeartbeatListener,
  OfficeEventListener,
  ProviderAvailability,
  ProviderModelOption,
  RunTaskRequest,
  RunTaskResult,
} from '@agent-office/shared';
import {
  buildEnvWithGit,
  resolveSafeCliBinary,
  sanitizeCliIdentifier,
} from '../common/fs-safety';
import {
  approvalPolicyPromptNotice,
  resolveApprovalPolicy,
} from '../common/approval-policy';
import { scratchEnv, scratchNotice } from './task-scratch';
import { getServerSessionToken } from '../common/local-auth';
import {
  ORCHESTRATOR_SERVER_NAME,
  resolveOrchestratorEntryScript,
  resolveOrchestratorServerUrl,
} from '../common/orchestrator-constants';
import { cliEffort, supportedEfforts } from '../common/cli-effort';
import {
  LEAD_REVIEW_PROTOCOL,
  ORCHESTRATOR_AUTO_APPROVED_TOOLS,
} from '../common/orchestrator-tools';
import { BaseCliAdapter, type CoalescingEmitter } from './base-cli.adapter';

const FALLBACK_CODEX_MODELS: ProviderModelOption[] = [
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
  { id: 'gpt-6.1', label: 'GPT-6.1' },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
  { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
  { id: 'gpt-6', label: 'GPT-6' },
  { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
];

export function buildOrchestratorMcpOverrides(
  request: RunTaskRequest,
  cwd: string,
): string[] {
  const orchestratorEntryScript = resolveOrchestratorEntryScript();
  const serverUrl = resolveOrchestratorServerUrl();
  const isWorker =
    request.agent.roleType === 'worker' || cwd !== request.room.folderPath;

  const envEntries: Record<string, string> = {
    AGENT_OFFICE_SERVER_URL: serverUrl,
    AGENT_OFFICE_SESSION_TOKEN: getServerSessionToken(),
    AGENT_OFFICE_ROOM_ID: request.room.id,
    AGENT_OFFICE_ROLE: isWorker ? 'worker' : 'lead',
    AGENT_OFFICE_AGENT_ID: request.agent.id,
    ...(request.taskId ? { AGENT_OFFICE_TASK_ID: request.taskId } : {}),
    ...(process.versions.electron ||
    process.env.AGENT_OFFICE_ELECTRON_HOST === '1'
      ? { ELECTRON_RUN_AS_NODE: '1' }
      : {}),
  };

  const prefix = `mcp_servers.${ORCHESTRATOR_SERVER_NAME}`;
  const flags: string[] = [
    '-c',
    `${prefix}.command=${JSON.stringify(process.execPath)}`,
    '-c',
    `${prefix}.args=${JSON.stringify([orchestratorEntryScript])}`,
    // wait_for_tasks can long-poll for 30 minutes; the CLI's default is only 60s.
    '-c',
    `${prefix}.tool_timeout_sec=1860`,
  ];
  for (const [k, v] of Object.entries(envEntries)) {
    flags.push('-c', `${prefix}.env.${k}=${JSON.stringify(v)}`);
  }
  for (const toolName of ORCHESTRATOR_AUTO_APPROVED_TOOLS) {
    flags.push('-c', `${prefix}.tools.${toolName}.approval_mode="approve"`);
  }
  return flags;
}

function discoverLocalCodexModels(): {
  defaultModel?: string;
  models: ProviderModelOption[];
} {
  const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  let defaultModel: string | undefined;

  const configPath = join(codexHome, 'config.toml');
  if (existsSync(configPath)) {
    try {
      const toml = readFileSync(configPath, 'utf-8');
      const m = toml.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
      if (m?.[1]) defaultModel = m[1].trim();
    } catch {
      // ignore
    }
  }

  const seen = new Map<string, ProviderModelOption>();
  const cachePath = join(codexHome, 'models_cache.json');
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf-8')) as {
        models?: Array<{
          slug?: string;
          display_name?: string;
          visibility?: string;
          supported_reasoning_levels?: Array<{ effort?: string }>;
        }>;
      };
      for (const item of parsed.models ?? []) {
        if (!item?.slug || item.visibility === 'hide') continue;
        seen.set(item.slug, {
          id: item.slug,
          label: item.display_name || item.slug,
          reasoningEfforts: Array.isArray(item.supported_reasoning_levels)
            ? supportedEfforts(
                'codex',
                item.supported_reasoning_levels.map((level) => level?.effort),
              )
            : undefined,
        });
      }
    } catch {
      // ignore
    }
  }

  for (const preset of FALLBACK_CODEX_MODELS) {
    if (!seen.has(preset.id)) {
      seen.set(preset.id, preset);
    }
  }

  if (defaultModel && !seen.has(defaultModel)) {
    seen.set(defaultModel, { id: defaultModel, label: defaultModel });
  }

  return { defaultModel, models: Array.from(seen.values()) };
}

function summarizeFirstLine(text: string, maxLen = 44): string {
  const first = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('```'));
  if (!first) return '输出回复中...';
  return first.length > maxLen ? `${first.slice(0, maxLen)}…` : first;
}

/** Per-run turn state collected from `codex exec --json` frames. */
interface CodexTurnState {
  turnCompleted: boolean;
  turnFailure?: string;
  /** Execution model observed from CLI stream events (used when profile.model was unset). */
  detectedModel?: string;
  /** Final `agent_message` text of the turn; only tracked for read-only reviews. */
  reviewResponse: string;
}

function safeModelId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    return sanitizeCliIdentifier(value.trim(), 'model');
  } catch {
    return undefined;
  }
}

/**
 * Maps one `codex exec --json` NDJSON frame onto office status events and turn state, and
 * returns the thread/session id it carries (if any).
 */
function handleCodexJsonLine(
  line: string,
  emitter: CoalescingEmitter,
  state: CodexTurnState,
  review: boolean,
): string | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const threadObj =
    parsed.thread && typeof parsed.thread === 'object'
      ? (parsed.thread as Record<string, unknown>)
      : undefined;
  const turnObj =
    parsed.turn && typeof parsed.turn === 'object'
      ? (parsed.turn as Record<string, unknown>)
      : undefined;
  const observedModel =
    safeModelId(parsed.model) ??
    safeModelId(threadObj?.model) ??
    safeModelId(turnObj?.model);
  if (observedModel) state.detectedModel = observedModel;
  const sessionId =
    typeof parsed.thread_id === 'string'
      ? parsed.thread_id
      : typeof parsed.session_id === 'string'
        ? parsed.session_id
        : undefined;

  const eventType = String(parsed.type ?? '');
  if (eventType === 'turn.completed') state.turnCompleted = true;
  if (eventType === 'turn.failed') {
    const failure = parsed.error as { message?: unknown } | undefined;
    state.turnFailure =
      typeof failure?.message === 'string'
        ? failure.message
        : 'Codex 回合执行失败，请查看任务日志。';
  }
  if (
    eventType === 'error' &&
    typeof parsed.message === 'string' &&
    /reconnect|timed out|connection/i.test(parsed.message)
  ) {
    emitter.emit('thinking', 'Codex 网络重连中...', trimmed);
  }
  // Ignore pure lifecycle envelopes (thread.started, turn.started, turn.completed)
  if (
    eventType === 'thread.started' ||
    eventType === 'turn.started' ||
    eventType === 'turn.completed'
  ) {
    return sessionId;
  }

  const item =
    parsed.item && typeof parsed.item === 'object'
      ? (parsed.item as Record<string, unknown>)
      : undefined;
  const itemType = String(item?.type ?? eventType);

  if (itemType === 'command_execution') {
    if (eventType === 'item.started') {
      emitter.emit('running_cmd', '执行命令中...', trimmed);
    }
  } else if (itemType === 'mcp_tool_call') {
    if (eventType === 'item.started') {
      const toolName = String(item?.tool ?? item?.name ?? 'MCP').replace(
        /^.*__/,
        '',
      );
      if (toolName === 'delegate_task' || toolName === 'delegate_batch') {
        emitter.emit('delegating', toolName === 'delegate_batch' ? '蜂巢模式 · 分派并行任务' : '分派子任务给专员…', trimmed);
      } else {
        emitter.emit('calling_mcp', `调用工具: ${toolName}`, trimmed);
      }
    }
  } else if (itemType === 'collab_tool_call') {
    const toolName = String(item?.tool ?? '');
    // Skip noisy internal `wait` polling ticks
    if (toolName && toolName !== 'wait' && eventType === 'item.started') {
      emitter.emit('delegating', '协同调度中...', trimmed);
    }
  } else if (itemType === 'file_change' || itemType.includes('patch')) {
    emitter.emit('writing', '写入工作区文件...', trimmed);
  } else if (itemType === 'agent_message') {
    if (review && eventType === 'item.completed') {
      state.reviewResponse =
        typeof item?.text === 'string' ? item.text.trim() : '';
    }
    if (typeof item?.text === 'string' && item.text.trim()) {
      emitter.emit('writing', summarizeFirstLine(item.text), trimmed);
    }
  } else if (itemType === 'reasoning') {
    if (emitter.lastStatus !== 'thinking') {
      emitter.emit('thinking', '思考推理中...', trimmed);
    }
  }
  return sessionId;
}

/**
 * Codex CLI Adapter.
 * Supports stdin streaming (`codex exec --trust --skip-git-repo-check -s workspace-write --json -`)
 * and Pass-Through session resume (`codex exec -s workspace-write resume --trust --skip-git-repo-check --json <sessionId> -`).
 * The prompt always travels over stdin, so it never hits argv length limits or cmd.exe parsing.
 */
export class CodexAdapter extends BaseCliAdapter {
  readonly provider = 'codex' as const;

  async checkAvailable(): Promise<ProviderAvailability> {
    const discovered = discoverLocalCodexModels();
    const res = await this.captureCliOutput(
      resolveSafeCliBinary('codex'),
      ['--version'],
      10_000,
    );
    if (res.timedOut) {
      return {
        available: false,
        ...discovered,
        reason: 'Codex CLI 版本检测超时，请检查 CLI 是否能正常启动。',
      };
    }
    return {
      available: res.spawned && res.code === 0,
      version: res.spawned ? res.stdout.trim() || undefined : undefined,
      ...discovered,
    };
  }

  async runTask(
    request: RunTaskRequest,
    onEvent: OfficeEventListener,
    onOutput?: HeartbeatListener,
  ): Promise<RunTaskResult> {
    const review = request.readOnlyReview === true;
    const policy = resolveApprovalPolicy(request.room);
    const policyNotice = review
      ? undefined
      : approvalPolicyPromptNotice(policy);
    const cwd = request.workingDir ?? request.room.folderPath;

    const sections = [
      `[Role: ${request.agent.title}]`,
      request.agent.instructions,
      ...(request.skillContext ? [request.skillContext] : []),
      ...(!review && request.memoryContext
        ? [
            request.sessionId
              ? [
                  `[长期记忆提醒]\n你的专属长期记忆位于 \`.agent-office/agents/${request.agent.id}/\`。若本轮发现新的项目规律或流程改进，请调用 \`record_memory(agentId="${request.agent.id}", ...)\` / \`evolve_playbook(agentId="${request.agent.id}", ...)\`，或在回复末尾附带 \`<!-- MEMORY_NOTE: ... -->\`。`,
                  ...(request.agent.roleType === 'lead' &&
                  !request.agent.instructions?.includes(LEAD_REVIEW_PROTOCOL)
                    ? [LEAD_REVIEW_PROTOCOL]
                    : []),
                ].join('\n\n')
              : request.memoryContext,
          ]
        : []),
      ...(policyNotice ? [policyNotice] : []),
      ...(request.mandate ? [`[Mandate / 授权边界]\n${request.mandate}`] : []),
      ...(!review && request.teamBrief ? [request.teamBrief] : []),
      ...(!review && request.priorSummary && !request.sessionId
        ? [`[近期线程上下文]\n${request.priorSummary}`]
        : []),
      ...(request.scratchDir ? [scratchNotice(request.scratchDir)] : []),
      `[Task]\n${request.prompt}`,
    ];
    const composedPrompt = sections.join('\n\n');

    const emitter = this.createEmitter(request, onEvent);
    const selectedModel = sanitizeCliIdentifier(request.agent.model, 'model');
    const effort = cliEffort(this.provider, request.agent.reasoningEffort);
    const safeSessionId = review
      ? undefined
      : sanitizeCliIdentifier(request.sessionId, 'sessionId');
    const modelTag = selectedModel ? ` (${selectedModel})` : '';

    emitter.emit(
      'thinking',
      !review && request.routeMode === 'pass_through'
        ? `直通续接会话${modelTag}，思考中...`
        : `正在分析任务${modelTag}...`,
    );

    const modelFlags = [
      ...(selectedModel ? ['-m', selectedModel] : []),
      ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
    ];
    // Reviews never inherit Office write tools, persisted project trust or a prior session.
    const mcpOverrides = review
      ? ['-c', 'mcp_servers={}']
      : buildOrchestratorMcpOverrides(request, cwd);
    // Headless workers must eventually return a connection failure to their supervisor.
    // Keep the CLI's bounded retry/fallback behavior instead of retrying forever.
    const connectionOverrides = [
      '-c',
      'features.unbounded_connection_retries=false',
    ];
    const fullAccess = !review && policy === 'full_access';
    // On Windows, user `~/.codex/config.toml` may configure `[windows] sandbox = "elevated"`,
    // whose setup helper fails headlessly (`orchestrator_helper_exit_nonzero`) when elevated
    // provisioning is incomplete. Force the unelevated Windows restricted-token sandbox for all
    // sandboxed modes (`read-only` and `workspace-write`) while keeping OS sandboxing intact.
    const windowsSandboxOverrides =
      process.platform === 'win32' && !fullAccess
        ? ['-c', 'windows.sandbox="unelevated"']
        : [];
    // `codex exec` is non-interactive: OnRequest immediately fails escalations with
    // `client approval request failed` (and codex 0.179+ warns unless `approval_policy="never"` is set).
    // Keep the OS sandbox (`-s read-only` / `-s workspace-write`) strict while suppressing headless
    // interactive approval deadlocks (`ask` mode uses `ask_user` via MCP).
    const headlessApprovalOverrides = !fullAccess
      ? ['-c', 'approval_policy="never"']
      : [];
    const args = safeSessionId
      ? [
          'exec',
          ...(fullAccess ? [] : ['-s', 'workspace-write']),
          ...mcpOverrides,
          ...connectionOverrides,
          ...windowsSandboxOverrides,
          ...headlessApprovalOverrides,
          'resume',
          '--trust',
          '--skip-git-repo-check',
          ...(fullAccess ? ['--dangerously-bypass-approvals-and-sandbox'] : []),
          ...modelFlags,
          '--json',
          safeSessionId,
          '-',
        ]
      : [
          ...(review
            ? ['-a', 'never', 'exec', '--ephemeral']
            : ['exec', '--trust']),
          '--skip-git-repo-check',
          ...(review
            ? ['-s', 'read-only']
            : fullAccess
              ? ['--dangerously-bypass-approvals-and-sandbox']
              : ['-s', 'workspace-write']),
          ...mcpOverrides,
          ...connectionOverrides,
          ...windowsSandboxOverrides,
          ...headlessApprovalOverrides,
          ...modelFlags,
          '--json',
          '-',
        ];

    let detectedSessionId = safeSessionId;
    const turn: CodexTurnState = {
      turnCompleted: false,
      detectedModel: selectedModel,
      reviewResponse: '',
    };
    return this.runStreamingTask({
      request,
      bin: resolveSafeCliBinary('codex'),
      args,
      cwd,
      env: buildEnvWithGit({
        AGENT_OFFICE_SESSION_TOKEN: review
          ? undefined
          : getServerSessionToken(),
        AGENT_OFFICE_ROOM_ID: request.room.id,
        AGENT_OFFICE_AGENT_ID: request.agent.id,
        ...(request.taskId ? { AGENT_OFFICE_TASK_ID: request.taskId } : {}),
        ...scratchEnv(request.scratchDir),
      }),
      stdinPayload: composedPrompt,
      emitter,
      onOutput,
      onLine: (line) => {
        const id = handleCodexJsonLine(line, emitter, turn, review);
        if (!review && id) detectedSessionId = id;
      },
      getSessionId: () => detectedSessionId,
      launchErrorBubble: 'codex 启动失败',
      finalize: (code) => {
        // A tool result or an unfinished turn containing a verdict is not a review.
        if (
          review &&
          code === 0 &&
          (!turn.turnCompleted || !turn.reviewResponse)
        ) {
          turn.turnFailure ??= 'Codex 未返回完整的复查结论。';
        }
        const resolvedModel =
          turn.detectedModel ??
          (code === 0 ? safeModelId(discoverLocalCodexModels().defaultModel) : undefined);
        return {
          failure: turn.turnFailure,
          output: review ? turn.reviewResponse : undefined,
          model: resolvedModel,
        };
      },
    });
  }
}
