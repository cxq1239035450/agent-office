import type {
  AgentWorkStatus,
  HeartbeatListener,
  OfficeEventListener,
  ProviderAvailability,
  RunTaskRequest,
  RunTaskResult,
} from '@agent-office/shared';
import {
  approvalPolicyPromptNotice,
  resolveApprovalPolicy,
} from '../common/approval-policy';
import { modelSettings } from '../common/cli-effort';
import {
  buildEnvWithGit,
  resolveSafeCliBinary,
  sanitizeCliIdentifier,
} from '../common/fs-safety';
import { getServerSessionToken } from '../common/local-auth';
import {
  ORCHESTRATOR_SERVER_NAME,
  ORCHESTRATOR_AUTO_APPROVED_TOOLS,
  resolveOrchestratorEntryScript,
  resolveOrchestratorServerUrl,
} from '../common/orchestrator-constants';
import { LEAD_REVIEW_PROTOCOL } from '../common/orchestrator-tools';
import {
  BaseCliAdapter,
  MAX_CAPTURE_CHARS,
  type CoalescingEmitter,
} from './base-cli.adapter';
import { scratchEnv, scratchNotice } from './task-scratch';

const readTools = ['Read', 'Glob', 'Grep'];
const aliasModels = ['sonnet', 'opus', 'haiku'].map((id) => ({
  id,
  label: 'Claude ' + id[0].toUpperCase() + id.slice(1),
}));
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = /^[a-z0-9][a-z0-9._:/@-]{0,127}$/i;

/** MCP config is per process. Values containing credentials travel via environment expansion, never as command line arguments or project files. */
function mcpConfig(
  request: RunTaskRequest,
  lead: boolean,
  env: NodeJS.ProcessEnv,
) {
  const { room, agent, taskId } = request;
  const variable = (name: string, value: string) => {
    env[name] = value;
    return '${' + name + '}';
  };
  const servers: Record<string, unknown> = Object.create(null);
  servers[ORCHESTRATOR_SERVER_NAME] = {
    type: 'stdio',
    command: process.execPath,
    args: [resolveOrchestratorEntryScript()],
    env: {
      AGENT_OFFICE_SERVER_URL: resolveOrchestratorServerUrl(),
      AGENT_OFFICE_SESSION_TOKEN: variable(
        'AGENT_OFFICE_SESSION_TOKEN',
        getServerSessionToken(),
      ),
      AGENT_OFFICE_ROOM_ID: room.id,
      AGENT_OFFICE_AGENT_ID: agent.id,
      AGENT_OFFICE_ROLE: lead ? 'lead' : 'worker',
      ...(taskId ? { AGENT_OFFICE_TASK_ID: taskId } : {}),
      ...(process.versions.electron ||
      process.env.AGENT_OFFICE_ELECTRON_HOST === '1'
        ? { ELECTRON_RUN_AS_NODE: '1' }
        : {}),
    },
  };
  let n = 0;
  const hide = (value: string) =>
    variable('AGENT_OFFICE_MCP_PARAM_' + ++n, value);
  for (const server of room.mcpServers ?? []) {
    if (
      !server.enabled ||
      server.name === ORCHESTRATOR_SERVER_NAME ||
      !agent.mcpServers?.includes(server.name)
    )
      continue;
    if (server.transport === 'stdio' && server.command) {
      servers[server.name] = {
        type: 'stdio',
        command: server.command,
        args: (server.args ?? []).map(hide),
        env: Object.fromEntries(
          Object.entries(server.env ?? {}).map(([k, v]) => [k, hide(v)]),
        ),
      };
    } else if (server.url) {
      servers[server.name] = { type: server.transport, url: hide(server.url) };
    }
  }
  return JSON.stringify({ mcpServers: servers });
}

function claudeLaunch(request: RunTaskRequest) {
  const { agent, room } = request;
  const review = request.readOnlyReview === true;
  const lead =
    !review &&
    agent.roleType === 'lead' &&
    agent.id === room.leadAgentId &&
    (request.workingDir ?? room.folderPath) === room.folderPath;
  const policy = resolveApprovalPolicy(room);
  const { model, reasoningEffort } = modelSettings(
    'claude',
    agent.model,
    agent.reasoningEffort,
  );
  const sessionId = review
    ? undefined
    : sanitizeCliIdentifier(request.sessionId, 'sessionId');
  const args = [
    '--print',
    '--verbose',
    '--output-format',
    'stream-json',
    '--strict-mcp-config',
    '--disable-slash-commands',
  ];
  if (model) args.push('--model', model);
  if (reasoningEffort) args.push('--effort', reasoningEffort);
  if (sessionId) args.push('--resume', sessionId);
  const env = buildEnvWithGit({ ...scratchEnv(request.scratchDir) });
  for (const key of Object.keys(env)) {
    if (
      /^(CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|AGENT_OFFICE_(?:SESSION_TOKEN|TERMINAL_TOKEN|ROOM_ID|AGENT_ID|ROLE|TASK_ID|SERVER_URL))$/i.test(
        key,
      )
    )
      delete env[key];
  }
  if (review) {
    // Restrict both built-in tools and external tools. Do not load project hooks, native sessions or remember this review.
    args.push(
      '--restricted',
      '--no-session-persistence',
      '--permission-mode',
      'dontAsk',
      '--tools',
      readTools.join(','),
      '--allowedTools',
      readTools.join(','),
      '--disallowedTools',
      'mcp__*',
    );
  } else {
    const tools = lead
      ? [...readTools, 'ToolSearch']
      : [...readTools, 'Edit', 'Write', 'Bash', 'ToolSearch'];
    const automatic = ORCHESTRATOR_AUTO_APPROVED_TOOLS.map(
      (name) => 'mcp__' + ORCHESTRATOR_SERVER_NAME + '__' + name,
    );
    const allowed = !lead && policy === 'full_access' ? tools : readTools;
    args.push(
      '--mcp-config',
      mcpConfig(request, lead, env),
      '--permission-mode',
      lead || policy === 'ask' ? 'dontAsk' : 'acceptEdits',
      '--tools',
      tools.join(','),
      '--allowedTools',
      [...allowed, ...automatic].join(','),
    );
  }
  const prompt = [
    '[Role] ' + agent.title + '\n' + agent.instructions,
    !review && request.skillContext,
    !review && request.memoryContext,
    lead && LEAD_REVIEW_PROTOCOL,
    !review && approvalPolicyPromptNotice(policy),
    request.mandate && '[Mandate]\n' + request.mandate,
    !review && request.teamBrief,
    !review &&
      !sessionId &&
      request.priorSummary &&
      '[Previous task summary]\n' + request.priorSummary,
    request.scratchDir && scratchNotice(request.scratchDir),
    '[Task]\n' + request.prompt,
  ]
    .filter(Boolean)
    .join('\n\n');
  return { args, env, prompt, sessionId, model, review };
}

function claudeFailure(message: string) {
  // CLI errors may include account identifiers, endpoint URLs and raw hook diagnostics.
  if (
    /余额不足|无可用资源包|insufficient[_ ](?:quota|credit|balance)|credit balance is too low/i.test(
      message,
    )
  ) {
    return 'Claude Code 上游余额不足或无可用资源包，请检查当前账号与服务商额度。';
  }
  if (/\b429\b|rate[_ ]limit/i.test(message))
    return 'Claude Code 请求受限（HTTP 429），请稍后重试或检查服务商额度。';
  if (
    /\b401\b|not logged in|invalid api key|authentication_error/i.test(message)
  )
    return 'Claude Code 身份验证失败，请在本机终端确认登录。';
  if (/\b403\b|permission_error/i.test(message))
    return 'Claude Code 拒绝访问，请检查账号与模型权限。';
  return message
    .replace(/https?:\/\/[^\s]+/gi, '[URL]')
    .replace(
      /((?:api[-_]?key|token|authorization)\s*[:=]\s*(?:bearer\s+)?)[^\s,]+/gi,
      '$1[已隐藏]',
    )
    .replace(/\bsk-[\w-]{8,}/g, '[已隐藏]')
    .slice(0, 1000);
}

function toolStatus(name: string): AgentWorkStatus {
  if (name.startsWith('mcp__')) return 'calling_mcp';
  if (readTools.includes(name)) return 'reading';
  if (name === 'Bash') return 'running_cmd';
  return 'writing';
}

/** Only a successful top-level result finishes the run. Tool outputs, subagent and assistant messages are progress. */
class ClaudeTurn {
  failure?: string;
  output?: string;
  model?: string;
  constructor(
    readonly review: boolean,
    public sessionId?: string,
  ) {}

  accept(line: string, emitter: CoalescingEmitter) {
    const event: unknown = JSON.parse(line);
    if (!record(event) || event.parent_tool_use_id) return;
    if (
      !this.review &&
      typeof event.session_id === 'string' &&
      identifier.test(event.session_id)
    )
      this.sessionId = event.session_id;
    if (event.type === 'system' && event.subtype === 'init') {
      if (typeof event.model === 'string' && identifier.test(event.model))
        this.model = event.model;
      if (!this.review && Array.isArray(event.mcp_servers)) {
        const office = event.mcp_servers.find(
          (s) => record(s) && s.name === ORCHESTRATOR_SERVER_NAME,
        );
        if (
          office &&
          ['failed', 'needs-auth', 'disabled'].includes(office.status)
        )
          this.failure = 'Claude Code 未能连接工作区协作服务。';
      }
    } else if (event.type === 'system' && event.subtype === 'api_retry') {
      emitter.emit(
        'thinking',
        event.error_status === 429
          ? 'Claude Code 请求受限（HTTP 429），正在重试'
          : 'Claude Code 正在重试连接',
      );
    } else if (
      event.type === 'assistant' &&
      record(event.message) &&
      Array.isArray(event.message.content)
    ) {
      for (const part of event.message.content) {
        if (!record(part)) continue;
        if (part.type === 'tool_use' && typeof part.name === 'string') {
          if (this.review && !readTools.includes(part.name))
            this.failure = '只读复查调用了未授权工具。';
          emitter.emit(
            toolStatus(part.name),
            'Claude Code · ' + part.name.slice(0, 100),
          );
        } else if (part.type === 'text')
          emitter.emit('writing', 'Claude Code 正在回复');
      }
    } else if (event.type === 'error' || event.is_error === true) {
      this.failure =
        typeof event.result === 'string'
          ? claudeFailure(event.result)
          : 'Claude Code 报告执行错误。';
    } else if (event.type === 'result') {
      if (
        event.subtype !== 'success' ||
        typeof event.result !== 'string' ||
        !event.result.trim()
      )
        this.failure = 'Claude Code 没有返回有效的最终结果。';
      else if (event.result.length > MAX_CAPTURE_CHARS)
        this.failure = 'Claude Code 的回复超过保存上限，请缩小任务范围。';
      else this.output = event.result;
    }
  }
}

/** Native Claude Code print mode. Health checks never issue an inference request. */
export class ClaudeAdapter extends BaseCliAdapter {
  readonly provider = 'claude' as const;
  private binary() {
    const bin = resolveSafeCliBinary('claude');
    if (bin.useShell)
      throw new Error(
        '请将 AGENT_OFFICE_CLAUDE_BIN 指向原生 Claude Code 可执行文件。',
      );
    return bin;
  }

  async checkAvailable(): Promise<ProviderAvailability> {
    try {
      const bin = this.binary();
      const version = await this.captureCliOutput(bin, ['--version'], 8000);
      if (version.code !== 0)
        return {
          available: false,
          reason: version.timedOut ? 'CLI 检测超时' : '未找到 Claude Code',
        };
      const [help, auth] = await Promise.all([
        this.captureCliOutput(bin, ['--help'], 8000),
        this.captureCliOutput(bin, ['auth', 'status', '--json'], 8000),
      ]);
      const detected = { version: version.stdout.trim(), models: aliasModels };
      if (help.timedOut || auth.timedOut)
        return { ...detected, available: false, reason: 'CLI 检测超时' };
      if (
        help.code !== 0 ||
        ![
          '--strict-mcp-config',
          '--restricted',
          'stream-json',
          '--tools',
          '--resume',
        ].every((flag) => help.stdout.includes(flag))
      )
        return {
          ...detected,
          available: false,
          reason: '不支持所需的 headless 参数',
        };
      try {
        const status = JSON.parse(auth.stdout);
        if (status?.loggedIn === false)
          return {
            ...detected,
            available: false,
            reason: '尚未登录 Claude Code',
          };
      } catch {
        /* Managed providers may not support the local auth query. */
      }
      return { ...detected, available: true };
    } catch {
      return { available: false, reason: '未找到 Claude Code' };
    }
  }

  async runTask(
    request: RunTaskRequest,
    onEvent: OfficeEventListener,
    onOutput?: HeartbeatListener,
  ): Promise<RunTaskResult> {
    const bin = this.binary();
    const launch = claudeLaunch(request);
    const emitter = this.createEmitter(request, onEvent);
    const turn = new ClaudeTurn(launch.review, launch.sessionId);
    emitter.emit(
      'thinking',
      'Claude Code' + (launch.model ? ' · ' + launch.model : ''),
    );
    const result = await this.runStreamingTask({
      request,
      bin,
      args: launch.args,
      env: launch.env,
      stdinPayload: launch.prompt + '\n',
      cwd: request.workingDir ?? request.room.folderPath,
      emitter,
      onOutput,
      onLine: (line) => turn.accept(line, emitter),
      getSessionId: () => turn.sessionId,
      launchErrorBubble: 'Claude Code 启动失败',
      finalize: (code) => ({
        model: turn.model,
        output: turn.output,
        failure:
          turn.failure ??
          (code === 0 && !turn.output
            ? 'Claude Code 在返回最终结果前退出。'
            : undefined),
      }),
    });
    if (result.success) return result;
    // Preserve the structured stream only in the spill log. It is not a conversation response.
    const failure = claudeFailure(
      result.error || 'Claude Code 未返回有效回复。',
    );
    return { ...result, error: failure, output: failure };
  }
}
