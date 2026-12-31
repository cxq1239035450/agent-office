import {
  CLI_ENGINES,
  normalizeReviewModelKey,
  type AgentProfile,
  type CliProvider,
} from './types/workspace.js';

/** Why a run failed for reasons that belong to the engine or its account, not to the task. */
export const ENGINE_FAILURE_KINDS = [
  'auth',
  'rate_limit',
  'quota',
  'network',
  'missing_cli',
] as const;
export type EngineFailureKind = (typeof ENGINE_FAILURE_KINDS)[number];

export const ENGINE_FAILURE_LABELS: Record<EngineFailureKind, string> = {
  auth: '未登录',
  rate_limit: '限流',
  quota: '额度不足',
  network: '网络异常',
  missing_cli: '命令缺失',
};

/** Stored on a failed task. `reassignedTo` is the task that took the work over. */
export interface EngineFailure {
  kind: EngineFailureKind;
  reassignedTo?: string;
}

/** Live state of one engine, shared by member selection, the lead's roster and the status bar. */
export interface EngineStatus {
  /** Result of the last probe. Absent when the engine has not been probed in this process. */
  available?: boolean;
  reason?: string;
  /** Tasks on this engine across all rooms, the lead's included. */
  running: number;
  queued: number;
  /** Specialist runs this engine executes at once. */
  limit: number;
  /** Set while the engine rests after a rate limit. */
  coolingUntil?: string;
  /** Most recent engine failure that a later success has not cleared. */
  lastFailure?: { kind: EngineFailureKind; at: string };
}

export type EngineStates = Partial<Record<CliProvider, EngineStatus>>;

export const engineName = (provider: CliProvider) =>
  CLI_ENGINES[provider]?.label ?? provider;

// Order matters: an exhausted quota is usually reported with HTTP 429 as well.
const FAILURE_PATTERNS: ReadonlyArray<[EngineFailureKind, RegExp]> = [
  [
    'quota',
    /余额不足|额度(?:不足|已用完|耗尽)|无可用资源包|insufficient[_ ](?:quota|credits?|balance)|credit balance is too low|exceeded your current quota|quota exceeded|usage limit reached|out of credits/i,
  ],
  [
    'rate_limit',
    /\b429\b|rate[_ -]?limit|too many requests|请求受限|限流|\b529\b|overloaded_error|resource_exhausted/i,
  ],
  [
    'auth',
    /\b401\b|not logged in|尚未登录|登录已失效|身份验证失败|invalid api key|authentication[_ ](?:error|required|failed)|unauthenticated|please (?:run .{0,40})?log ?in/i,
  ],
  [
    'missing_cli',
    /\bENOENT\b|is not recognized as an internal or external command|command not found|无法将.{0,80}识别为|未找到可执行文件|CLI 未安装/i,
  ],
  [
    'network',
    /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH)\b|fetch failed|socket hang up|getaddrinfo|network (?:error|is unreachable)|连接(?:超时|失败|被重置)|网络(?:错误|异常|不可用)/i,
  ],
];

/**
 * Sorts an engine's error message into one cause. Only the adapter's own error text is passed
 * here, never the model's output, so a task that merely talks about HTTP 401 is not affected.
 */
export function classifyEngineFailure(
  text?: string,
): EngineFailureKind | undefined {
  const message = text?.slice(0, 4000);
  if (!message) return undefined;
  return FAILURE_PATTERNS.find(([, pattern]) => pattern.test(message))?.[0];
}

/** Why members on this engine should not be picked right now, or undefined when it can run. */
export function engineBlock(
  status?: Pick<
    EngineStatus,
    'available' | 'reason' | 'coolingUntil' | 'lastFailure'
  >,
  now = Date.now(),
): string | undefined {
  if (!status) return undefined;
  if (status.available === false) return '引擎不可用';
  const left = status.coolingUntil ? Date.parse(status.coolingUntil) - now : 0;
  if (left > 0) return `限流冷却中，约 ${Math.ceil(left / 1000)} 秒`;
  // A network blip passes on its own and a rate limit ends with its rest; the other causes
  // need the user.
  const kind = status.lastFailure?.kind;
  if (kind && kind !== 'network' && kind !== 'rate_limit')
    return '最近一次执行' + ENGINE_FAILURE_LABELS[kind];
  return undefined;
}

export interface TeamEngineAdvice {
  level: 'warning' | 'info';
  message: string;
}

/**
 * Independent review needs a second model, and a team on one engine stops as a whole when that
 * account is rate limited. Says so while a team is put together.
 */
export function teamEngineAdvice(
  agents: ReadonlyArray<Pick<AgentProfile, 'provider' | 'model'>>,
): TeamEngineAdvice | undefined {
  if (agents.length < 2) return undefined;
  const models = agents.map((a) => normalizeReviewModelKey(a.model));
  const engines = [...new Set(agents.map((a) => a.provider))];
  const other = (Object.keys(CLI_ENGINES) as CliProvider[]).find(
    (id) => !engines.includes(id),
  );
  const hint = other
    ? `建议至少一位成员改用其他引擎，例如 ${engineName(other)}。`
    : '建议至少一位成员改用不同的模型。';
  if (models[0] && models.every((m) => m === models[0]))
    return {
      level: 'warning',
      message: `所有成员使用同一个模型（${models[0]}），改动无法由不同模型独立复查。${hint}`,
    };
  if (engines.length === 1 && other)
    return {
      level: 'info',
      message: `所有成员都在 ${engineName(engines[0])} 上，该账号限流或登录失效时整个团队会停工。${hint}`,
    };
  return undefined;
}
