import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
import {
  approvalPolicyPromptNotice,
  resolveApprovalPolicy,
} from '../common/approval-policy';
import { scratchEnv, scratchNotice } from './task-scratch';
import { getServerSessionToken } from '../common/local-auth';
import { cliEffort, supportedEfforts } from '../common/cli-effort';

const MAX_CAPTURE = 256_000;
const MAX_LINE = 1_048_576;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/;
const bounded = (text: string, chunk: string) =>
  (text + chunk).slice(-MAX_CAPTURE);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function stopProcess(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
    });
    killer.on('error', () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* Already exited. */
      }
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        /* Already exited. */
      }
    }
  }
}

/** Extract only model labels and IDs; credentials in settings never enter health responses. */
export function discoverFactoryModels(
  help: string,
  settings: unknown = {},
): {
  models: ProviderModelOption[];
  defaultModel?: string;
} {
  const models = new Map<string, ProviderModelOption>();
  const add = (id: unknown, label?: unknown) => {
    if (typeof id === 'string' && identifier.test(id)) {
      models.set(id, {
        id,
        label:
          typeof label === 'string'
            ? label.replace(/\s*\(default\)\s*/g, '').trim()
            : id,
      });
    }
  };
  let inModels = false;
  // eslint-disable-next-line no-control-regex -- strips ANSI color escapes from CLI help output
  const lines = help.replace(/\u001b\[[0-9;]*m/g, '').split(/\r?\n/);
  for (const line of lines) {
    if (/^Available Models:\s*$/.test(line.trim())) {
      inModels = true;
      continue;
    }
    if (!inModels) continue;
    if (/^\S/.test(line) && line.trim()) break;
    const match = line.match(/^\s+([a-zA-Z0-9][a-zA-Z0-9._:/@-]*)\s{2,}(.+)$/);
    if (match && !/\[Deprecated\]/i.test(match[2])) add(match[1], match[2]);
  }
  // Droid lists supported levels by display name in a separate section of exec --help.
  const byLabel = new Map(
    [...models.values()].map((model) => [model.label, model]),
  );
  for (const line of lines) {
    const match = line.match(
      /^\s*-\s+(.+?): supports reasoning:\s*(Yes|No);\s*supported:\s*\[([^\]]*)\]/i,
    );
    if (!match) continue;
    const model = byLabel.get(match[1]);
    if (model)
      model.reasoningEfforts =
        match[2].toLowerCase() === 'no'
          ? []
          : supportedEfforts(
              'factory',
              match[3].split(',').map((value) => value.trim()),
            );
  }
  let defaultModel = help.match(
    /--model\s+<id>[^\r\n]*\(default:\s*["']?([^\s"')]+)["']?\)/,
  )?.[1];
  if (record(settings)) {
    if (typeof settings.model === 'string' && identifier.test(settings.model))
      defaultModel = settings.model;
    if (Array.isArray(settings.customModels))
      settings.customModels.forEach((item, index) => {
        if (!record(item)) return;
        const label =
          typeof item.displayName === 'string' ? item.displayName : item.model;
        const id =
          typeof item.id === 'string'
            ? item.id
            : typeof label === 'string'
              ? `custom:${label.trim().replace(/\s+/g, '-')}-${index}`
              : undefined;
        add(id, label);
      });
  }
  if (defaultModel && !identifier.test(defaultModel)) defaultModel = undefined;
  if (defaultModel && !models.has(defaultModel)) add(defaultModel);
  return { models: [...models.values()], defaultModel };
}

interface FactoryAdapterOptions {
  spawnProcess?: typeof spawn;
  resolveBinary?: () => { command: string; useShell: boolean };
  stopProcess?: (child: ChildProcess) => void;
  settingsDirectory?: string;
  probeTimeoutMs?: number;
}

/** Factory's native Droid CLI; no remote Agent endpoint or extra model API key is required. */
export class FactoryAdapter implements CliRuntimeAdapter {
  readonly provider = 'factory' as const;
  private readonly spawnProcess: typeof spawn;
  private readonly resolveBinary: () => { command: string; useShell: boolean };
  private readonly stopProcess: (child: ChildProcess) => void;
  private readonly settingsDirectory: string;
  private readonly probeTimeoutMs: number;
  private readonly active = new Map<
    string,
    { roomId: string; agentId: string; child: ChildProcess; cancelled: boolean }
  >();

  constructor(options: FactoryAdapterOptions = {}) {
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.resolveBinary =
      options.resolveBinary ?? (() => resolveSafeCliBinary('droid'));
    this.stopProcess = options.stopProcess ?? stopProcess;
    this.settingsDirectory =
      options.settingsDirectory ?? join(homedir(), '.factory');
    this.probeTimeoutMs = options.probeTimeoutMs ?? 10_000;
  }

  private binary(): string {
    const bin = this.resolveBinary();
    // Model IDs are validated and the prompt goes over stdin. Requiring a native
    // executable also keeps arbitrary working-directory paths out of cmd.exe.
    if (bin.useShell)
      throw new Error(
        'Factory 需要原生 droid.exe；请将 AGENT_OFFICE_FACTORY_BIN 指向该文件。',
      );
    return bin.command;
  }

  private probe(
    command: string,
    args: string[],
  ): Promise<{ ok: boolean; output: string; timedOut?: boolean }> {
    return new Promise((resolve) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.spawnProcess(command, args, {
          shell: false,
          windowsHide: true,
          stdio: 'pipe',
        });
      } catch {
        resolve({ ok: false, output: '' });
        return;
      }
      let output = '',
        settled = false;
      const finish = (ok: boolean, timedOut = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok, output, timedOut });
      };
      const timer = setTimeout(() => {
        finish(false, true);
        this.stopProcess(child);
      }, this.probeTimeoutMs);
      child.stdin.on('error', () => {});
      child.stdin.end();
      child.stdout.setEncoding('utf8');
      child.stderr.resume();
      child.stdout.on('data', (chunk) => {
        output = bounded(output, chunk.toString());
      });
      child.on('error', () => finish(false));
      child.on('close', (code) => finish(code === 0));
    });
  }

  async checkAvailable(): Promise<ProviderAvailability> {
    try {
      const command = this.binary();
      const version = await this.probe(command, ['--version']);
      if (version.timedOut)
        return { available: false, reason: 'Factory CLI 版本检测超时。' };
      if (!version.ok)
        return {
          available: false,
          reason:
            '未找到可运行的 Factory CLI。安装 Droid，或设置 AGENT_OFFICE_FACTORY_BIN 后重启后端。',
        };
      const help = await this.probe(command, ['exec', '--help']);
      if (help.timedOut)
        return {
          available: false,
          version: version.output.trim(),
          reason: 'Factory CLI 功能检测超时。',
        };
      if (!help.ok || !help.output.includes('stream-json'))
        return {
          available: false,
          version: version.output.trim(),
          reason:
            '当前 Droid 不支持所需的 headless JSON 模式，请更新 Factory CLI。',
        };
      let settings: unknown = {};
      try {
        settings = JSON.parse(
          readFileSync(join(this.settingsDirectory, 'settings.json'), 'utf8'),
        );
      } catch {
        /* Defaults from CLI help. */
      }
      return {
        available: true,
        version: version.output.trim(),
        ...discoverFactoryModels(help.output, settings),
        reason:
          '已检测到 Droid；模型列表来自本机 CLI。运行任务需要已有 Factory 登录或 FACTORY_API_KEY。',
      };
    } catch (error) {
      return {
        available: false,
        reason:
          error instanceof Error ? error.message : 'Factory CLI 检测失败。',
      };
    }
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
    const taskId = request.taskId ?? randomUUID();
    let command: string,
      model: string | undefined,
      sessionId: string | undefined,
      effort: string | undefined;
    try {
      command = this.binary();
      model = sanitizeCliIdentifier(request.agent.model, 'model');
      effort = cliEffort(this.provider, request.agent.reasoningEffort);
      sessionId = review
        ? undefined
        : sanitizeCliIdentifier(request.sessionId, 'sessionId');
    } catch (error) {
      return {
        success: false,
        output: '',
        error: error instanceof Error ? error.message : 'Factory 参数无效。',
      };
    }
    const emit = (
      status: AgentWorkStatus,
      bubbleText: string,
      detail?: string,
    ) =>
      onEvent({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        taskId,
        roomId: request.room.id,
        agentId: request.agent.id,
        provider: this.provider,
        status,
        bubbleText,
        detail,
      });
    const prompt = [
      `[Role: ${request.agent.title}]\n${request.agent.instructions}`,
      request.skillContext,
      !review && request.memoryContext,
      policyNotice,
      request.mandate && `[Mandate]\n${request.mandate}`,
      !review && request.teamBrief,
      !review &&
        !sessionId &&
        request.priorSummary &&
        `[Previous task summary]\n${request.priorSummary}`,
      request.scratchDir && scratchNotice(request.scratchDir),
      `[Task]\n${request.prompt}`,
    ]
      .filter(Boolean)
      .join('\n\n');
    const cwd = request.workingDir ?? request.room.folderPath;
    const isLead =
      !review &&
      request.agent.roleType === 'lead' &&
      cwd === request.room.folderPath;
    // Headless Medium cancels write-capable MCP orchestration instead of prompting.
    // Give the router High only with a tool allowlist: no shell, edits, unrelated
    // MCP servers or native subagents. Workers retain Medium and server role checks.
    const routerTools = [
      'Read',
      'Grep',
      'Glob',
      'LS',
      'TodoWrite',
      'ToolSearch',
      'Script',
      'WaitForScript',
      'MCP:agent-office-orchestrator',
    ].join(',');
    // Default Droid exec is read-only. Restrict reviews to file inspection without MCP or shell.
    const workerAuto =
      policy === 'full_access' ? 'high' : policy === 'ask' ? 'low' : 'medium';
    const permissions = review
      ? ['--only-tools', 'Read,Grep,Glob,LS']
      : [
          '--auto',
          isLead ? 'high' : workerAuto,
          ...(isLead ? ['--only-tools', routerTools] : []),
        ];
    const args = [
      'exec',
      '--output-format',
      'stream-json',
      ...permissions,
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--reasoning-effort', effort] : []),
      ...(sessionId ? ['--session-id', sessionId] : []),
    ];
    emit('thinking', `Factory${model ? ` · ${model}` : ''}`);
    return new Promise((resolve) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.spawnProcess(command, args, {
          cwd,
          shell: false,
          windowsHide: true,
          stdio: 'pipe',
          detached: process.platform !== 'win32',
          env: buildEnvWithGit({
            AGENT_OFFICE_SERVER_URL:
              process.env.AGENT_OFFICE_SERVER_URL ??
              `http://127.0.0.1:${process.env.PORT ?? 3001}`,
            AGENT_OFFICE_SESSION_TOKEN: review
              ? undefined
              : getServerSessionToken(),
            AGENT_OFFICE_ROOM_ID: request.room.id,
            AGENT_OFFICE_AGENT_ID: request.agent.id,
            AGENT_OFFICE_ROLE: isLead ? 'lead' : 'worker',
            AGENT_OFFICE_TASK_ID: taskId,
            ...scratchEnv(request.scratchDir),
            ...(process.versions.electron ||
            process.env.AGENT_OFFICE_ELECTRON_HOST === '1'
              ? { ELECTRON_RUN_AS_NODE: '1' }
              : {}),
          }),
        });
      } catch (error) {
        resolve({
          success: false,
          output: '',
          error: error instanceof Error ? error.message : 'Factory 启动失败。',
        });
        return;
      }
      const active = {
        roomId: request.room.id,
        agentId: request.agent.id,
        child,
        cancelled: false,
      };
      this.active.set(taskId, active);
      let lineBuffer = '',
        stderr = '',
        output = '',
        completed = false,
        settled = false,
        failure: string | undefined,
        detectedModel = model;
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        this.active.delete(taskId);
        const success =
          code === 0 &&
          completed &&
          !!output.trim() &&
          !failure &&
          !active.cancelled;
        const error = active.cancelled
          ? 'Factory 任务已停止。'
          : failure ||
            (code !== 0
              ? stderr.trim() || `Factory exited with code ${code}`
              : 'Droid 未返回有效的完成结果，请查看任务日志。');
        if (success)
          onOutput?.(
            JSON.stringify({
              type: 'factory.result',
              text: output,
              session_id: sessionId,
              ...(detectedModel ? { model: detectedModel } : {}),
            }) + '\n',
            'stdout',
          );
        emit(
          success ? 'idle' : 'error',
          success ? 'Factory 任务完成' : 'Factory 任务失败',
          success ? undefined : error,
        );
        resolve({
          success,
          output,
          sessionId,
          ...(detectedModel ? { model: detectedModel } : {}),
          ...(success ? {} : { error }),
        });
      };
      const handle = (line: string) => {
        if (!line.trim()) return;
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          return;
        }
        if (!record(value)) return;
        if (
          value.type === 'tool_result' &&
          (value.isError === true || value.is_error === true) &&
          /Tool execution cancelled by user/i.test(
            JSON.stringify(value.error ?? value),
          )
        ) {
          failure =
            'Factory 工具调用被取消，派单或写入可能未完成。请检查 CLI 工具权限或人工取消记录；不能将此任务视为完成。';
        }
        if (
          !review &&
          typeof value.session_id === 'string' &&
          identifier.test(value.session_id)
        ) {
          if (sessionId !== value.session_id)
            request.onSessionId?.(value.session_id);
          sessionId = value.session_id;
        }
        if (value.type !== 'tool_call' && value.type !== 'tool_result') {
          const nestedInit = record(value.init) ? value.init : undefined;
          const nestedResult = record(value.result) ? value.result : undefined;
          const observedModel =
            (typeof value.model === 'string' && value.model.trim()) ||
            (typeof nestedInit?.model === 'string' &&
              nestedInit.model.trim()) ||
            (typeof nestedResult?.model === 'string' &&
              nestedResult.model.trim()) ||
            '';
          if (observedModel && identifier.test(observedModel)) {
            detectedModel = observedModel;
          }
        }
        if (
          value.type === 'error' ||
          value.is_error === true ||
          (value.isError === true && value.type === 'completion')
        ) {
          failure =
            typeof value.message === 'string'
              ? value.message
              : 'Droid 报告执行错误。';
        }
        if (value.type === 'completion' || value.type === 'result') {
          completed = true;
          if (value.type === 'result' && value.subtype !== 'success')
            failure = 'Droid 返回了非成功结果。';
          const text =
            value.type === 'completion' ? value.finalText : value.result;
          if (typeof text === 'string') {
            if (text.length > MAX_CAPTURE)
              failure = 'Factory 结果超过保存上限，请缩小任务范围。';
            output = text.slice(0, MAX_CAPTURE);
          }
        } else if (value.type === 'tool_call') {
          const tool = String(value.toolName ?? value.name ?? 'tool');
          const status: AgentWorkStatus = /execute|shell|command/i.test(tool)
            ? 'running_cmd'
            : /read|grep|glob|^ls$/i.test(tool)
              ? 'reading'
              : /edit|write|create/i.test(tool)
                ? 'writing'
                : 'calling_mcp';
          emit(status, `Factory · ${tool}`, line);
        } else if (value.type === 'message')
          emit('writing', 'Factory 正在生成回复');
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString();
        onOutput?.(text, 'stdout');
        lineBuffer += text;
        let newline: number;
        while ((newline = lineBuffer.indexOf('\n')) >= 0) {
          if (newline > MAX_LINE) {
            failure = 'Factory 单条事件过大。';
            this.stopProcess(child);
            return;
          }
          handle(lineBuffer.slice(0, newline));
          lineBuffer = lineBuffer.slice(newline + 1);
        }
        if (lineBuffer.length > MAX_LINE) {
          failure = 'Factory 单条事件过大。';
          this.stopProcess(child);
        }
      });
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        stderr = bounded(stderr, text);
        onOutput?.(text, 'stderr');
      });
      child.on('error', (error) => {
        failure = `Factory 启动失败：${error.message}`;
        finish(null);
      });
      child.on('close', (code) => {
        if (lineBuffer.length <= MAX_LINE) handle(lineBuffer);
        finish(code);
      });
      child.stdin.on('error', (error) => {
        failure = `Factory 无法接收任务：${error.message}`;
        this.stopProcess(child);
      });
      // stdin avoids prompt quoting on every platform, including quotes/newlines/metacharacters.
      child.stdin.end(prompt + '\n');
    });
  }

  /** Stop native Droid children during server shutdown, including pending tool requests. */
  async stopAll(): Promise<void> {
    for (const active of this.active.values()) {
      active.cancelled = true;
      this.stopProcess(active.child);
    }
  }

  async stopTask(
    roomId: string,
    agentId: string,
    taskId?: string,
  ): Promise<void> {
    for (const [id, active] of this.active) {
      if (
        active.roomId === roomId &&
        active.agentId === agentId &&
        (!taskId || id === taskId)
      ) {
        active.cancelled = true;
        this.stopProcess(active.child);
      }
    }
  }
}
