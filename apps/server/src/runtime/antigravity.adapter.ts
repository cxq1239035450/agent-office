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
import { BaseCliAdapter, type CoalescingEmitter } from './base-cli.adapter';
import { modelSettings } from '../common/cli-effort';

const AGY_AUTH_MESSAGE =
  'agy 登录已失效或尚未登录。请在本机终端运行 agy 完成登录，再重试任务。';
const needsLogin = (text: string) =>
  /Authentication required|Please (?:visit .* to )?log in|not (?:logged|signed) in|unauthenticated/i.test(
    text,
  );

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

/** Per-run state collected from agy `stream-json` frames. */
interface AgyRunState {
  sessionId?: string;
  detectedModel?: string;
  runFailure?: string;
  finalResponse?: string;
}

function safeAgyModel(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    return sanitizeCliIdentifier(value.trim(), 'model');
  } catch {
    return undefined;
  }
}

function handleAgyJsonLine(
  rawLine: string,
  emitter: CoalescingEmitter,
  state: AgyRunState,
  review: boolean,
): void {
  const line = rawLine.trim();
  if (!line) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  if (!review && typeof parsed.session_id === 'string') {
    state.sessionId = parsed.session_id;
  } else if (!review && typeof parsed.conversation_id === 'string') {
    state.sessionId = parsed.conversation_id;
  }
  // agy 1.5+ uses event/step_update/result, older versions use type.
  const type = String(parsed.event ?? parsed.type ?? '');
  const result =
    parsed.result && typeof parsed.result === 'object'
      ? (parsed.result as Record<string, unknown>)
      : undefined;
  const initObj =
    parsed.init && typeof parsed.init === 'object'
      ? (parsed.init as Record<string, unknown>)
      : undefined;
  const observedModel =
    safeAgyModel(parsed.model) ??
    safeAgyModel(result?.model) ??
    safeAgyModel(initObj?.model);
  if (observedModel) state.detectedModel = observedModel;
  if (!review && typeof result?.conversation_id === 'string') {
    state.sessionId = result.conversation_id;
  }
  if (type === 'result' && typeof result?.response === 'string') {
    state.finalResponse = result.response;
  }
  if (type === 'result' && result?.status && result.status !== 'SUCCESS') {
    state.runFailure = `agy 执行未完成（${String(result.status)}）：${String(result.error ?? result.response ?? '请查看任务日志')}`;
  }
  if (
    type === 'step_update' &&
    parsed.step_update &&
    typeof parsed.step_update === 'object'
  ) {
    const step = parsed.step_update as Record<string, unknown>;
    const stepType = String(step.step_type ?? '');
    if (step.state === 'ACTIVE' && /tool|command|mcp/.test(stepType)) {
      emitter.emit('calling_mcp', `调用工具: ${stepType}`, line);
    } else if (
      stepType === 'agent_response' &&
      typeof step.text_delta === 'string'
    ) {
      emitter.emit('writing', '生成回复中...', line);
    }
    return;
  }
  if (type.includes('tool')) {
    emitter.emit(
      'calling_mcp',
      `调用工具: ${String(parsed.name ?? 'tool')}`,
      line,
    );
  } else {
    emitter.emit('writing', '生成回复中...', line);
  }
}

/** Antigravity (`agy`) CLI adapter using `--output-format stream-json` NDJSON output. */
export class AntigravityAdapter extends BaseCliAdapter {
  readonly provider = 'antigravity' as const;

  /** RuntimeService owns the cache. Every explicit recheck must query the current account. */
  private async fetchModels(): Promise<
    Pick<ProviderAvailability, 'models' | 'reason'>
  > {
    const res = await this.captureCliOutput(
      resolveSafeCliBinary('agy'),
      ['models'],
      15_000,
      (out, err) => needsLogin(out) || needsLogin(err),
    );
    if (res.aborted || needsLogin(res.stdout + res.stderr)) {
      return { models: FALLBACK_AGY_MODELS, reason: AGY_AUTH_MESSAGE };
    }
    if (res.timedOut) {
      return {
        models: FALLBACK_AGY_MODELS,
        reason: 'agy 模型列表请求超时，暂用本地预设。',
      };
    }
    if (!res.spawned || res.code !== 0) {
      return { models: FALLBACK_AGY_MODELS, reason: 'agy 模型列表检测失败。' };
    }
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
    if (parsed.length === 0) {
      return {
        models: FALLBACK_AGY_MODELS,
        reason: 'agy 模型列表为空，暂用本地预设。',
      };
    }
    return { models: parsed };
  }

  async checkAvailable(): Promise<ProviderAvailability> {
    const res = await this.captureCliOutput(
      resolveSafeCliBinary('agy'),
      ['--version'],
      10_000,
    );
    if (res.timedOut) {
      return {
        available: false,
        reason: 'agy CLI 版本检测超时，请检查 CLI 是否能正常启动。',
        models: FALLBACK_AGY_MODELS,
      };
    }
    const versionRes = {
      available: res.spawned && res.code === 0,
      version: res.spawned ? res.stdout.trim() || undefined : undefined,
    };
    if (!versionRes.available)
      return { ...versionRes, models: FALLBACK_AGY_MODELS };
    const catalog = await this.fetchModels();
    return {
      ...versionRes,
      ...catalog,
      available: catalog.reason !== AGY_AUTH_MESSAGE,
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
      ...(!review && request.memoryContext ? [request.memoryContext] : []),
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
    const { model: selectedModel, reasoningEffort } = modelSettings(
      this.provider,
      request.agent.model,
      request.agent.reasoningEffort,
    );
    const safeSessionId = review
      ? undefined
      : sanitizeCliIdentifier(request.sessionId, 'sessionId');
    const modelTag = selectedModel ? ` (${selectedModel})` : '';

    emitter.emit(
      'thinking',
      !review && request.routeMode === 'pass_through'
        ? `直通接收指令${modelTag}，思考中...`
        : `Antigravity 正在思考${modelTag}...`,
    );

    const bin = resolveSafeCliBinary('agy');
    // A .cmd wrapper must never receive prompt text on its cmd.exe line, and long prompts exceed
    // argv limits; both cases use stream-json stdin. Short prompts to native binaries keep `-p`.
    const useStdinJson =
      bin.useShell ||
      Buffer.byteLength(composedPrompt, 'utf8') > MAX_ARGV_PROMPT_BYTES;
    // Plan mode and terminal sandboxing are best-effort; the server also verifies the tree.
    const workspaceFlags = review
      ? ['--mode', 'plan', '--sandbox', '--disable-slash-commands']
      : policy === 'full_access'
        ? ['--add-dir', cwd, '--mode', 'auto', '--dangerously-skip-permissions']
        : policy === 'ask'
          ? ['--add-dir', cwd, '--mode', 'accept-edits', '--sandbox']
          : ['--add-dir', cwd, '--mode', 'auto'];
    const commonArgs = [
      ...workspaceFlags,
      ...(selectedModel ? ['--model', selectedModel] : []),
      ...(reasoningEffort ? ['--effort', reasoningEffort] : []),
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

    const state: AgyRunState = {
      sessionId: safeSessionId,
      detectedModel: selectedModel,
    };
    return this.runStreamingTask({
      request,
      bin,
      args,
      cwd,
      env: buildEnvWithGit({
        AGENT_OFFICE_SESSION_TOKEN: review
          ? undefined
          : getServerSessionToken(),
        AGENT_OFFICE_ROOM_ID: request.room.id,
        AGENT_OFFICE_AGENT_ID: request.agent.id,
        AGENT_OFFICE_ROLE:
          !review && request.agent.roleType === 'lead' ? 'lead' : 'worker',
        ...(request.taskId ? { AGENT_OFFICE_TASK_ID: request.taskId } : {}),
        ...scratchEnv(request.scratchDir),
      }),
      stdinPayload: useStdinJson
        ? `${JSON.stringify({ type: 'user', content: composedPrompt })}\n`
        : undefined,
      emitter,
      onOutput,
      onLine: (line) => handleAgyJsonLine(line, emitter, state, review),
      getSessionId: () => state.sessionId,
      launchErrorBubble: 'agy 启动失败',
      // This non-interactive process cannot complete OAuth. Failing promptly keeps the
      // supervisor from mistaking an authentication prompt for a deadlock.
      detectStderrFailure: (stderr) => {
        if (!needsLogin(stderr)) return undefined;
        emitter.emit('error', 'agy 需要重新登录', AGY_AUTH_MESSAGE);
        return AGY_AUTH_MESSAGE;
      },
      finalize: (code) => {
        if (review && code === 0 && !state.finalResponse?.trim()) {
          state.runFailure ??= 'Antigravity 未返回完整的复查结论。';
        }
        if (
          code === 0 &&
          !state.runFailure &&
          state.finalResponse !== undefined
        ) {
          onOutput?.(
            JSON.stringify({
              type: 'agy.result',
              text: state.finalResponse,
              conversation_id: state.sessionId,
            }) + '\n',
            'stdout',
          );
        }
        return {
          failure: state.runFailure,
          output: state.finalResponse?.trim(),
          model: state.detectedModel,
        };
      },
    });
  }
}
