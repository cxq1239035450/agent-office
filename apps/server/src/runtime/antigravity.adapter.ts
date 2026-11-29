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

const MAX_CAPTURE_CHARS = 256_000;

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
      const timer = setTimeout(() => {
        killProcessTree(child);
        resolve(FALLBACK_AGY_MODELS);
      }, 6000);
      child.stdout.on('data', (chunk) => (out += chunk.toString()));
      child.on('error', () => {
        clearTimeout(timer);
        resolve(FALLBACK_AGY_MODELS);
      });
      child.on('close', () => {
        clearTimeout(timer);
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
          resolve(parsed);
        } else {
          resolve(FALLBACK_AGY_MODELS);
        }
      });
    });
  }

  async checkAvailable(): Promise<ProviderAvailability> {
    const bin = resolveSafeCliBinary('agy');
    const versionRes = await new Promise<{
      available: boolean;
      version?: string;
    }>((resolve) => {
      const child = spawn(bin.command, ['--version'], {
        shell: bin.useShell,
        windowsHide: true,
      });
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk.toString()));
      child.on('error', () => resolve({ available: false }));
      child.on('close', (code) => {
        resolve({ available: code === 0, version: out.trim() || undefined });
      });
    });

    const models = versionRes.available
      ? await this.fetchModelsOnce()
      : FALLBACK_AGY_MODELS;

    return {
      ...versionRes,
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
          AGENT_OFFICE_ROOM_ID: request.room.id,
          AGENT_OFFICE_AGENT_ID: request.agent.id,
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
          const type = String(parsed.type ?? '');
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
        if (code === 0) {
          emit('idle', '任务完成');
          resolve({
            success: true,
            output: stdoutBuf.trim(),
            sessionId: detectedSessionId,
          });
        } else {
          emit('error', `执行异常 (exit ${code})`, stderrBuf.trim());
          resolve({
            success: false,
            output: stdoutBuf.trim(),
            sessionId: detectedSessionId,
            error: stderrBuf.trim() || `Process exited with code ${code}`,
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
