import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  AgentWorkStatus,
  CliRuntimeAdapter,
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
import { getServerSessionToken } from '../common/local-auth';
import { LEAD_REVIEW_PROTOCOL, ORCHESTRATOR_AUTO_APPROVED_TOOLS } from '../common/orchestrator-tools';

const MAX_CAPTURE_CHARS = 256_000;

function appendBounded(buf: string, chunk: string): string {
  const next = buf + chunk;
  return next.length > MAX_CAPTURE_CHARS
    ? next.slice(next.length - MAX_CAPTURE_CHARS)
    : next;
}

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
  const orchestratorEntryScript =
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
    );
  const serverUrl =
    process.env.AGENT_OFFICE_SERVER_URL ??
    `http://127.0.0.1:${process.env.PORT ?? 3001}`;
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

  const prefix = 'mcp_servers.agent-office-orchestrator';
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
        }>;
      };
      for (const item of parsed.models ?? []) {
        if (!item?.slug || item.visibility === 'hide') continue;
        seen.set(item.slug, {
          id: item.slug,
          label: item.display_name || item.slug,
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

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
    });
    killer.on('error', () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore
    }
  }
}

function summarizeFirstLine(text: string, maxLen = 44): string {
  const first = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('```'));
  if (!first) return '输出回复中...';
  return first.length > maxLen ? `${first.slice(0, maxLen)}…` : first;
}

/**
 * Codex CLI Adapter.
 * Supports stdin streaming (`codex exec --trust --skip-git-repo-check -s workspace-write --json -`)
 * and Pass-Through session resume (`codex exec -s workspace-write resume --trust --skip-git-repo-check --json <sessionId> -`).
 */
export class CodexAdapter implements CliRuntimeAdapter {
  readonly provider = 'codex' as const;
  private activeByTask = new Map<string, ChildProcess>();
  private tasksByAgent = new Map<string, Set<string>>();

  async checkAvailable(): Promise<ProviderAvailability> {
    const discovered = discoverLocalCodexModels();
    const bin = resolveSafeCliBinary('codex');
    return new Promise((resolve) => {
      const child = spawn(bin.command, ['--version'], {
        shell: bin.useShell,
        windowsHide: true,
      });
      let out = '';
      let settled = false;
      const finish = (result: ProviderAvailability) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        killProcessTree(child);
        finish({ available: false, ...discovered, reason: 'Codex CLI 版本检测超时，请检查 CLI 是否能正常启动。' });
      }, 10_000);
      child.stdin.end();
      child.stdout.on('data', (chunk) => (out = appendBounded(out, chunk.toString())));
      child.stderr.resume();
      child.on('error', () => finish({ available: false, ...discovered }));
      child.on('close', (code) => {
        finish({
          available: code === 0,
          version: out.trim() || undefined,
          ...discovered,
        });
      });
    });
  }

  async runTask(
    request: RunTaskRequest,
    onEvent: OfficeEventListener,
    onOutput?: HeartbeatListener,
  ): Promise<RunTaskResult> {
    const review = request.readOnlyReview === true;
    const agentKey = `${request.room.id}:${request.agent.id}`;
    const taskKey = request.taskId ?? randomUUID();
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
                  ...(request.agent.roleType === 'lead' && !request.agent.instructions?.includes(LEAD_REVIEW_PROTOCOL)
                    ? [LEAD_REVIEW_PROTOCOL]
                    : []),
                ].join('\n\n')
              : request.memoryContext,
          ]
        : []),
      ...(request.mandate ? [`[Mandate / 授权边界]\n${request.mandate}`] : []),
      ...(!review && request.priorSummary && !request.sessionId
        ? [`[近期线程上下文]\n${request.priorSummary}`]
        : []),
      `[Task]\n${request.prompt}`,
    ];
    const composedPrompt = sections.join('\n\n');

    let lastStatus: AgentWorkStatus | null = null;
    let lastBubble = '';

    const emit = (
      status: AgentWorkStatus,
      bubbleText?: string,
      detail?: string,
    ) => {
      const normalizedBubble = bubbleText ?? '';
      // Coalesce consecutive identical status + bubble emissions for the same run
      if (status === lastStatus && normalizedBubble === lastBubble) {
        return;
      }
      lastStatus = status;
      lastBubble = normalizedBubble;
      onEvent({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        roomId: request.room.id,
        agentId: request.agent.id,
        provider: this.provider,
        taskId: request.taskId,
        status,
        bubbleText,
        detail,
      });
    };

    const selectedModel = sanitizeCliIdentifier(request.agent.model, 'model');
    const safeSessionId = review ? undefined : sanitizeCliIdentifier(request.sessionId, 'sessionId');
    const modelTag = selectedModel ? ` (${selectedModel})` : '';

    emit(
      'thinking',
      !review && request.routeMode === 'pass_through'
        ? `直通续接会话${modelTag}，思考中...`
        : `正在分析任务${modelTag}...`,
    );

    const bin = resolveSafeCliBinary('codex');

    return new Promise((resolve) => {
      const modelFlags = selectedModel ? ['-m', selectedModel] : [];
      // Reviews never inherit Office write tools, persisted project trust or a prior session.
      const mcpOverrides = review ? ['-c', 'mcp_servers={}'] : buildOrchestratorMcpOverrides(request, cwd);
      // Headless workers must eventually return a connection failure to their supervisor.
      // Keep the CLI's bounded retry/fallback behavior instead of retrying forever.
      const connectionOverrides = ['-c', 'features.unbounded_connection_retries=false'];
      const args = safeSessionId
        ? [
            'exec',
            '-s',
            'workspace-write',
            ...mcpOverrides,
            ...connectionOverrides,
            'resume',
            '--trust',
            '--skip-git-repo-check',
            ...modelFlags,
            '--json',
            safeSessionId,
            '-',
          ]
        : [
            ...(review ? ['-a', 'never', 'exec', '--ephemeral'] : ['exec', '--trust']),
            '--skip-git-repo-check',
            '-s',
            review ? 'read-only' : 'workspace-write',
            ...mcpOverrides,
            ...connectionOverrides,
            ...modelFlags,
            '--json',
            '-',
          ];

      const child = spawn(bin.command, args, {
        cwd,
        shell: bin.useShell,
        windowsHide: true,
        env: buildEnvWithGit({
          AGENT_OFFICE_SESSION_TOKEN: review ? undefined : getServerSessionToken(),
          AGENT_OFFICE_ROOM_ID: request.room.id,
          AGENT_OFFICE_AGENT_ID: request.agent.id,
          ...(request.taskId ? { AGENT_OFFICE_TASK_ID: request.taskId } : {}),
        }),
      });

      this.trackProcess(agentKey, taskKey, child);
      child.stdin.write(composedPrompt);
      child.stdin.end();

      let stdoutBuf = '';
      let lineBuf = '';
      let stderrBuf = '';
      let detectedSessionId = safeSessionId;
      let turnFailure: string | undefined;
      let reviewResponse = '';
      let turnCompleted = false;

      const handleJsonLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (!review && typeof parsed.thread_id === 'string') {
            detectedSessionId = parsed.thread_id;
          } else if (!review && typeof parsed.session_id === 'string') {
            detectedSessionId = parsed.session_id;
          }

          const eventType = String(parsed.type ?? '');
          if (eventType === 'turn.completed') turnCompleted = true;
          if (eventType === 'turn.failed') {
            const failure = parsed.error as { message?: unknown } | undefined;
            turnFailure = typeof failure?.message === 'string' ? failure.message : 'Codex 回合执行失败，请查看任务日志。';
          }
          if (eventType === 'error' && typeof parsed.message === 'string' &&
              /reconnect|timed out|connection/i.test(parsed.message)) {
            emit('thinking', 'Codex 网络重连中...', trimmed);
          }
          // Ignore pure lifecycle envelopes (thread.started, turn.started, turn.completed)
          if (
            eventType === 'thread.started' ||
            eventType === 'turn.started' ||
            eventType === 'turn.completed'
          ) {
            return;
          }

          const item =
            parsed.item && typeof parsed.item === 'object'
              ? (parsed.item as Record<string, unknown>)
              : undefined;
          const itemType = String(item?.type ?? eventType);

          if (itemType === 'command_execution') {
            if (eventType === 'item.started') {
              emit('running_cmd', '执行命令中...', trimmed);
            }
          } else if (itemType === 'mcp_tool_call') {
            if (eventType === 'item.started') {
              const toolName = String(
                item?.tool ?? item?.name ?? 'MCP',
              ).replace(/^.*__/, '');
              if (toolName === 'delegate_task') {
                emit('delegating', '分派子任务给专员...', trimmed);
              } else {
                emit('calling_mcp', `调用工具: ${toolName}`, trimmed);
              }
            }
          } else if (itemType === 'collab_tool_call') {
            const toolName = String(item?.tool ?? '');
            // Skip noisy internal `wait` polling ticks
            if (toolName && toolName !== 'wait' && eventType === 'item.started') {
              emit('delegating', '协同调度中...', trimmed);
            }
          } else if (itemType === 'file_change' || itemType.includes('patch')) {
            emit('writing', '写入工作区文件...', trimmed);
          } else if (itemType === 'agent_message') {
            if (review && eventType === 'item.completed') {
              reviewResponse = typeof item?.text === 'string' ? item.text.trim() : '';
            }
            if (typeof item?.text === 'string' && item.text.trim()) {
              emit('writing', summarizeFirstLine(item.text), trimmed);
            }
          } else if (itemType === 'reasoning') {
            if (lastStatus !== 'thinking') {
              emit('thinking', '思考推理中...', trimmed);
            }
          }
        } catch {
          // Ignore non-JSON lines
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stdoutBuf = appendBounded(stdoutBuf, text);
        lineBuf += text;
        onOutput?.(text, 'stdout');

        const parts = lineBuf.split('\n');
        lineBuf = parts.pop() ?? '';
        for (const completeLine of parts) {
          handleJsonLine(completeLine);
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stderrBuf = appendBounded(stderrBuf, text);
        onOutput?.(text, 'stderr');
      });

      child.on('error', (err) => {
        this.untrackProcess(agentKey, taskKey);
        emit('error', 'codex 启动失败', err.message);
        resolve({
          success: false,
          output: '',
          sessionId: detectedSessionId,
          error: err.message,
        });
      });

      child.on('close', (code) => {
        if (lineBuf.trim()) {
          handleJsonLine(lineBuf);
          lineBuf = '';
        }
        this.untrackProcess(agentKey, taskKey);
        // A tool result or an unfinished turn containing a verdict is not a review.
        if (review && code === 0 && (!turnCompleted || !reviewResponse)) {
          turnFailure ??= 'Codex 未返回完整的复查结论。';
        }
        if (code === 0 && !turnFailure) {
          emit('idle', '任务完成');
          resolve({
            success: true,
            output: review ? reviewResponse : stdoutBuf.trim(),
            sessionId: detectedSessionId,
          });
        } else {
          emit('error', `执行异常 (exit ${code})`, turnFailure || stderrBuf.trim());
          resolve({
            success: false,
            output: stdoutBuf.trim(),
            sessionId: detectedSessionId,
            error: turnFailure || stderrBuf.trim() || `Process exited with code ${code}`,
          });
        }
      });
    });
  }

  async stopTask(
    roomId: string,
    agentId: string,
    taskId?: string,
  ): Promise<void> {
    const agentKey = `${roomId}:${agentId}`;
    if (taskId) {
      const child = this.activeByTask.get(taskId);
      if (child) {
        killProcessTree(child);
        this.untrackProcess(agentKey, taskId);
      }
      return;
    }

    const tasks = this.tasksByAgent.get(agentKey);
    if (!tasks) return;
    for (const id of Array.from(tasks)) {
      const child = this.activeByTask.get(id);
      if (child) {
        killProcessTree(child);
      }
      this.untrackProcess(agentKey, id);
    }
  }

  private trackProcess(
    agentKey: string,
    taskKey: string,
    child: ChildProcess,
  ): void {
    this.activeByTask.set(taskKey, child);
    let set = this.tasksByAgent.get(agentKey);
    if (!set) {
      set = new Set();
      this.tasksByAgent.set(agentKey, set);
    }
    set.add(taskKey);
  }

  private untrackProcess(agentKey: string, taskKey: string): void {
    this.activeByTask.delete(taskKey);
    const set = this.tasksByAgent.get(agentKey);
    if (set) {
      set.delete(taskKey);
      if (set.size === 0) this.tasksByAgent.delete(agentKey);
    }
  }
}
