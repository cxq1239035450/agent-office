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
import { BaseCliAdapter, type CoalescingEmitter } from './base-cli.adapter';

const FALLBACK_AGY_MODELS: ProviderModelOption[] = [
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
];

/**
 * Prompts above this size go through stream-json stdin instead of `-p <prompt>`: Windows caps the
 * whole command line at 32 767 UTF-16 units and Linux caps one argv entry at 128 KiB, while
 * composed prompts (task + memory + skills) can exceed 64k characters.
 */
const MAX_ARGV_PROMPT_BYTES = 16_000;

function handleAgyJsonLine(
  rawLine: string,
  emitter: CoalescingEmitter,
): string | undefined {
  const line = rawLine.trim();
  if (!line) return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const type = String(parsed.type ?? '');
  if (type.includes('tool')) {
    emitter.emit('calling_mcp', `调用工具: ${String(parsed.name ?? 'tool')}`, line);
  } else {
    emitter.emit('writing', '生成回复中...', line);
  }
  if (typeof parsed.session_id === 'string') return parsed.session_id;
  if (typeof parsed.conversation_id === 'string') return parsed.conversation_id;
  return undefined;
}

/** Antigravity (`agy`) CLI adapter using `--output-format stream-json` NDJSON output. */
export class AntigravityAdapter extends BaseCliAdapter {
  readonly provider = 'antigravity' as const;
  private cachedModels: ProviderModelOption[] | null = null;

  private async fetchModelsOnce(): Promise<ProviderModelOption[]> {
    if (this.cachedModels) return this.cachedModels;
    const res = await this.captureCliOutput(
      resolveSafeCliBinary('agy'),
      ['models'],
      6000,
    );
    if (!res.spawned || res.timedOut) return FALLBACK_AGY_MODELS;
    const parsed: ProviderModelOption[] = [];
    for (const rawLine of res.stdout.split(/\r?\n/)) {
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
    if (parsed.length === 0) return FALLBACK_AGY_MODELS;
    this.cachedModels = parsed;
    return parsed;
  }

  async checkAvailable(): Promise<ProviderAvailability> {
    const res = await this.captureCliOutput(resolveSafeCliBinary('agy'), [
      '--version',
    ]);
    const versionRes = {
      available: res.spawned && res.code === 0,
      version: res.spawned ? res.stdout.trim() || undefined : undefined,
    };
    const models = versionRes.available
      ? await this.fetchModelsOnce()
      : FALLBACK_AGY_MODELS;
    return { ...versionRes, models };
  }

  async runTask(
    request: RunTaskRequest,
    onEvent: OfficeEventListener,
    onOutput?: HeartbeatListener,
  ): Promise<RunTaskResult> {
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

    const emitter = this.createEmitter(request, onEvent);
    const selectedModel = sanitizeCliIdentifier(request.agent.model, 'model');
    const safeSessionId = sanitizeCliIdentifier(request.sessionId, 'sessionId');
    const modelTag = selectedModel ? ` (${selectedModel})` : '';

    emitter.emit(
      'thinking',
      request.routeMode === 'pass_through'
        ? `直通接收指令${modelTag}，思考中...`
        : `Antigravity 正在思考${modelTag}...`,
    );

    const bin = resolveSafeCliBinary('agy');
    // A .cmd wrapper must never receive prompt text on its cmd.exe line, and long prompts exceed
    // argv limits; both cases use stream-json stdin. Short prompts to native binaries keep `-p`.
    const useStdinJson =
      bin.useShell ||
      Buffer.byteLength(composedPrompt, 'utf8') > MAX_ARGV_PROMPT_BYTES;
    const commonArgs = [
      '--add-dir',
      cwd,
      ...(selectedModel ? ['--model', selectedModel] : []),
      ...(safeSessionId ? ['--conversation', safeSessionId] : []),
    ];
    const args = useStdinJson
      ? [
          ...commonArgs,
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '-p',
          'Follow stdin message.',
        ]
      : [...commonArgs, '--output-format', 'stream-json', '-p', composedPrompt];

    let detectedSessionId = safeSessionId;
    return this.runStreamingTask({
      request,
      bin,
      args,
      cwd,
      env: buildEnvWithGit({
        AGENT_OFFICE_ROOM_ID: request.room.id,
        AGENT_OFFICE_AGENT_ID: request.agent.id,
        ...(request.taskId ? { AGENT_OFFICE_TASK_ID: request.taskId } : {}),
      }),
      stdinPayload: useStdinJson
        ? `${JSON.stringify({ type: 'user', content: composedPrompt })}\n`
        : undefined,
      emitter,
      onOutput,
      onLine: (line) => {
        detectedSessionId = handleAgyJsonLine(line, emitter) ?? detectedSessionId;
      },
      getSessionId: () => detectedSessionId,
      launchErrorBubble: 'agy 启动失败',
    });
  }
}
