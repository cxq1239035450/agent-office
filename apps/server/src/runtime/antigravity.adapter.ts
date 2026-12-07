import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type {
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

const MAX_CAPTURE_CHARS = 256_000;
const AGY_AUTH_MESSAGE = 'agy 登录已失效或尚未登录。请在本机终端运行 agy 完成登录，再重试任务。';
const needsLogin = (text: string) => /Authentication required|Please (?:visit .* to )?log in|not (?:logged|signed) in|unauthenticated/i.test(text);

function appendBounded(buf: string, chunk: string): string {
  const next = buf + chunk;
  return next.length > MAX_CAPTURE_CHARS
    ? next.slice(next.length - MAX_CAPTURE_CHARS)
    : next;
}

const FALLBACK_AGY_MODELS: ProviderModelOption[] = [
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
];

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

export class AntigravityAdapter implements CliRuntimeAdapter {
  readonly provider = 'antigravity' as const;
  private activeByTask = new Map<string, ChildProcess>();
  private tasksByAgent = new Map<string, Set<string>>();
  private cachedModels: ProviderModelOption[] | null = null;
  private modelProbeReason?: string;

  private fetchModelsOnce(): Promise<ProviderModelOption[]> {
    if (this.cachedModels) {
      return Promise.resolve(this.cachedModels);
    }
    const bin = resolveSafeCliBinary('agy');
    return new Promise((resolve) => {
      const child = spawn(bin.command, ['models'], {
        shell: bin.useShell,
        windowsHide: true,
      });
      let out = '';
      let stderr = '';
      let settled = false;
      this.modelProbeReason = undefined;
      const finish = (models: ProviderModelOption[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(models);
      };
      const timer = setTimeout(() => {
        killProcessTree(child);
        this.modelProbeReason = 'agy 模型列表请求超时，暂用本地预设；请检查网络或运行 agy usage 检查登录。';
        finish(FALLBACK_AGY_MODELS);
      }, 6000);
      child.stdin.end();
      child.stdout.on('data', (chunk) => (out = appendBounded(out, chunk.toString())));
      child.stderr.on('data', (chunk) => {
        stderr = appendBounded(stderr, chunk.toString());
        if (needsLogin(stderr)) {
          this.modelProbeReason = AGY_AUTH_MESSAGE;
          killProcessTree(child);
          finish(FALLBACK_AGY_MODELS);
        }
      });
      child.on('error', () => {
        this.modelProbeReason = 'agy 模型列表检测失败。';
        finish(FALLBACK_AGY_MODELS);
      });
      child.on('close', (code) => {
        if (settled) return;
        if (needsLogin(out + stderr)) this.modelProbeReason = AGY_AUTH_MESSAGE;
        if (code !== 0 || this.modelProbeReason) { finish(FALLBACK_AGY_MODELS); return; }
        const parsed: ProviderModelOption[] = [];
        for (const rawLine of out.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith('Fetching')) continue;
          const [id, ...rest] = line.split(/\t+/);
          if (id && /^[a-z0-9._-]+$/i.test(id)) {
            parsed.push({
              id: id.trim(),
              label: rest.join(' ').trim() || id.trim(),
            });
          }
        }
        if (parsed.length > 0) {
          this.cachedModels = parsed;
          finish(parsed);
        } else {
          finish(FALLBACK_AGY_MODELS);
        }
      });
    });
  }

  async checkAvailable(): Promise<ProviderAvailability> {
    const bin = resolveSafeCliBinary('agy');
    const versionRes = await new Promise<{
      available: boolean;
      version?: string;
      reason?: string;
    }>((resolve) => {
      const child = spawn(bin.command, ['--version'], {
        shell: bin.useShell,
        windowsHide: true,
      });
      let out = '';
      let settled = false;
      const finish = (result: { available: boolean; version?: string; reason?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        killProcessTree(child);
        finish({ available: false, reason: 'agy CLI 版本检测超时，请检查 CLI 是否能正常启动。' });
      }, 10_000);
      child.stdin.end();
      child.stdout.on('data', (chunk) => (out = appendBounded(out, chunk.toString())));
      child.stderr.resume();
      child.on('error', () => finish({ available: false }));
      child.on('close', (code) => {
        finish({ available: code === 0, version: out.trim() || undefined });
      });
    });

    const models = versionRes.available
      ? await this.fetchModelsOnce()
      : FALLBACK_AGY_MODELS;

    return {
      ...versionRes,
      ...(this.modelProbeReason ? { reason: this.modelProbeReason } : {}),
      ...(this.modelProbeReason === AGY_AUTH_MESSAGE ? { available: false } : {}),
      models,
    };
  }

  async runTask(
    request: RunTaskRequest,
    onEvent: OfficeEventListener,
    onOutput?: HeartbeatListener,
  ): Promise<RunTaskResult> {
    const agentKey = `${request.room.id}:${request.agent.id}`;
    const taskKey = request.taskId ?? randomUUID();
    const cwd = request.workingDir ?? request.room.folderPath;

    const sections = [
      `[Role: ${request.agent.title}]`,
      request.agent.instructions,
      ...(request.skillContext ? [request.skillContext] : []),
      ...(request.memoryContext ? [request.memoryContext] : []),
      ...(request.mandate ? [`[Mandate / 授权边界]\n${request.mandate}`] : []),
      ...(request.priorSummary && !request.sessionId
        ? [`[近期线程上下文]\n${request.priorSummary}`]
        : []),
      `[Task]\n${request.prompt}`,
    ];
    const composedPrompt = sections.join('\n\n');

    let lastStatus: Parameters<OfficeEventListener>[0]['status'] | null = null;
    let lastBubble = '';

    const emit = (
      status: Parameters<OfficeEventListener>[0]['status'],
      bubbleText?: string,
      detail?: string,
    ) => {
      const normalized = bubbleText ?? '';
      if (status === lastStatus && normalized === lastBubble) {
        return;
      }
      lastStatus = status;
      lastBubble = normalized;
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
    const safeSessionId = sanitizeCliIdentifier(request.sessionId, 'sessionId');
    const modelTag = selectedModel ? ` (${selectedModel})` : '';

    emit(
      'thinking',
      request.routeMode === 'pass_through'
        ? `直通接收指令${modelTag}，思考中...`
        : `Antigravity 正在思考${modelTag}...`,
    );

    const bin = resolveSafeCliBinary('agy');

    return new Promise((resolve) => {
      // When bin.useShell is false (native agy.exe / POSIX binary), pass -p directly via argv
      // without any shell interpretation. If falling back to a .cmd wrapper, use stream-json stdin
      // so user prompt characters never pass through cmd.exe!
      const useStdinJson = bin.useShell;
      const args = useStdinJson
        ? [
            '--add-dir',
            cwd,
            ...(selectedModel ? ['--model', selectedModel] : []),
            ...(safeSessionId ? ['--conversation', safeSessionId] : []),
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '-p',
            'Follow stdin message.',
          ]
        : [
            '--add-dir',
            cwd,
            ...(selectedModel ? ['--model', selectedModel] : []),
            ...(safeSessionId ? ['--conversation', safeSessionId] : []),
            '--output-format',
            'stream-json',
            '-p',
            composedPrompt,
          ];

      const child = spawn(bin.command, args, {
        cwd,
        shell: bin.useShell,
        windowsHide: true,
        env: buildEnvWithGit({
          AGENT_OFFICE_SESSION_TOKEN: getServerSessionToken(),
          AGENT_OFFICE_ROOM_ID: request.room.id,
          AGENT_OFFICE_AGENT_ID: request.agent.id,
          AGENT_OFFICE_ROLE: request.agent.roleType === 'lead' ? 'lead' : 'worker',
          ...(request.taskId ? { AGENT_OFFICE_TASK_ID: request.taskId } : {}),
        }),
      });

      this.trackProcess(agentKey, taskKey, child);
      if (useStdinJson) {
        child.stdin.write(
          `${JSON.stringify({ type: 'user', content: composedPrompt })}\n`,
        );
        child.stdin.end();
      } else {
        child.stdin.end();
      }

      let stdoutBuf = '';
      let lineBuf = '';
      let stderrBuf = '';
      let detectedSessionId = safeSessionId;
      let runFailure: string | undefined;
      let finalResponse: string | undefined;

      const handleJsonLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (typeof parsed.session_id === 'string') {
            detectedSessionId = parsed.session_id;
          } else if (typeof parsed.conversation_id === 'string') {
            detectedSessionId = parsed.conversation_id;
          }
          const type = String(parsed.event ?? parsed.type ?? '');
          // agy 1.5+ uses event/step_update/result, older versions use type.
          const result = parsed.result && typeof parsed.result === 'object'
            ? parsed.result as Record<string, unknown> : undefined;
          if (typeof result?.conversation_id === 'string') detectedSessionId = result.conversation_id;
          if (type === 'result' && typeof result?.response === 'string') finalResponse = result.response;
          if (type === 'result' && result?.status && result.status !== 'SUCCESS') {
            runFailure = `agy 执行未完成（${String(result.status)}）：${String(result.error ?? result.response ?? '请查看任务日志')}`;
          }
          if (type === 'step_update' && parsed.step_update && typeof parsed.step_update === 'object') {
            const step = parsed.step_update as Record<string, unknown>;
            const stepType = String(step.step_type ?? '');
            if (step.state === 'ACTIVE' && /tool|command|mcp/.test(stepType)) {
              emit('calling_mcp', `调用工具: ${stepType}`, line);
            } else if (stepType === 'agent_response' && typeof step.text_delta === 'string') {
              emit('writing', '生成回复中...', line);
            }
            return;
          }
          if (type.includes('tool')) {
            emit(
              'calling_mcp',
              `调用工具: ${String(parsed.name ?? 'tool')}`,
              line,
            );
          } else {
            emit('writing', '生成回复中...', line);
          }
        } catch {
          // Non-JSON line fallback
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stdoutBuf = appendBounded(stdoutBuf, text);
        onOutput?.(text, 'stdout');
        lineBuf += text;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? '';
        for (const line of lines) {
          handleJsonLine(line);
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stderrBuf = appendBounded(stderrBuf, text);
        onOutput?.(text, 'stderr');
        if (!runFailure && needsLogin(stderrBuf)) {
          runFailure = AGY_AUTH_MESSAGE;
          emit('error', 'agy 需要重新登录', AGY_AUTH_MESSAGE);
          // This non-interactive process cannot complete OAuth. Return promptly so
          // the supervisor does not mistake an authentication prompt for a deadlock.
          killProcessTree(child);
        }
      });

      child.on('error', (err) => {
        this.untrackProcess(agentKey, taskKey);
        emit('error', 'agy 启动失败', err.message);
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
        if (code === 0 && !runFailure) {
          if (finalResponse !== undefined) {
            onOutput?.(JSON.stringify({ type: 'agy.result', text: finalResponse, conversation_id: detectedSessionId }) + '\n', 'stdout');
          }
          emit('idle', '任务完成');
          resolve({
            success: true,
            output: finalResponse?.trim() ?? stdoutBuf.trim(),
            sessionId: detectedSessionId,
          });
        } else {
          emit('error', `执行异常 (exit ${code})`, runFailure || stderrBuf.trim());
          resolve({
            success: false,
            output: stdoutBuf.trim(),
            sessionId: detectedSessionId,
            error: runFailure || stderrBuf.trim() || `Process exited with code ${code}`,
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
