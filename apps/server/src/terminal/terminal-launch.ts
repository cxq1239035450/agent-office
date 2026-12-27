import { BadRequestException } from '@nestjs/common';
import {
  CLI_ENGINES,
  CLI_PROVIDERS,
  type AgentProfile,
  type RoomConfig,
} from '@agent-office/shared';
import {
  accessSync,
  constants,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { modelSettings } from '../common/cli-effort';
import { buildEnvWithGit, resolveSafeCliBinary } from '../common/fs-safety';
import { ORCHESTRATOR_SERVER_NAME } from '../common/orchestrator-constants';

export interface TerminalLaunch {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cleanup?: () => void;
}

function directory(folder: string) {
  try {
    if (isAbsolute(folder) && statSync(folder).isDirectory())
      return realpathSync.native(folder);
  } catch {
    // Keep filesystem errors and paths out of the socket error.
  }
  throw new BadRequestException('工作区目录不可用，请检查本地文件夹。');
}

const HOST_ONLY = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_UNIQUE_ID',
  'NODE_INSPECT_RESUME_ON_START',
  'BASH_ENV',
  'ENV',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'PWD',
  'TERM',
  'COLORTERM',
]);

function terminalEnvironment(
  room: RoomConfig,
  agent: AgentProfile,
  cwd: string,
) {
  // Preserve user logins, proxies, Git and PATH, but never inherit the host's
  // task credentials, IPC descriptors or parent CLI's session identity.
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(buildEnvWithGit({}))) {
    if (value === undefined || HOST_ONLY.has(key.toUpperCase())) continue;
    if (/^(AGENT_OFFICE_|ELECTRON_|NODE_REPL_|NODE_CHANNEL_)/i.test(key))
      continue;
    if (/^CODEX_/i.test(key) && !/^CODEX_(HOME|API_KEY)$/i.test(key)) continue;
    env[key] = value;
  }
  return Object.assign(env, {
    AGENT_OFFICE_ROOM_ID: room.id,
    AGENT_OFFICE_AGENT_ID: agent.id,
    PWD: cwd,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  });
}

function executable(file: string) {
  if (!isAbsolute(file)) return false;
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Never fall back to cmd.exe or the PTY's working directory for binary lookup. */
function fromPath(name: string) {
  return (process.env.PATH ?? '')
    .split(delimiter)
    .filter(isAbsolute)
    .map((dir) => join(dir, name))
    .find(executable);
}

// node-pty re-quotes argv on Windows. Resolve a standard npm shim to its
// JavaScript entry directly instead of passing a shell command through ConPTY.
function npmShim(shim: string) {
  try {
    if (!isAbsolute(shim) || statSync(shim).size > 16384) return;
    const script = readFileSync(shim, 'utf8').match(
      /"%dp0%\\(node_modules\\[A-Za-z0-9_@.\\-]+\.[cm]?js)"\s+%\*/i,
    )?.[1];
    if (!script || script.split('\\').includes('..')) return;
    const entry = join(dirname(shim), script);
    const adjacent = join(dirname(shim), 'node.exe');
    const file = executable(adjacent) ? adjacent : fromPath('node.exe');
    if (file && statSync(entry).isFile()) return { file, args: [entry] };
  } catch {
    // Unknown launchers must be replaced with a native binary.
  }
}

function cli(name: (typeof CLI_ENGINES)[keyof typeof CLI_ENGINES]['binary']) {
  const { command, useShell } = resolveSafeCliBinary(name);
  const windows = process.platform === 'win32';
  const file =
    command === name ? fromPath(windows ? name + '.exe' : name) : command;
  if (
    !useShell &&
    file &&
    executable(file) &&
    (!windows || /\.exe$/i.test(file))
  )
    return { file, args: [] as string[] };
  if (windows) {
    const wrapper = useShell
      ? command
      : command === name
        ? fromPath(name + '.cmd')
        : undefined;
    const shim = wrapper && npmShim(wrapper);
    if (shim) return shim;
  }
  throw new BadRequestException(
    '未找到可直接启动的 ' + name + '，请检查安装或改用系统终端。',
  );
}

function shell() {
  if (process.platform === 'win32') {
    const file = join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    if (executable(file)) return { file, args: ['-NoLogo', '-NoProfile'] };
  } else {
    if (process.platform === 'darwin' && executable('/bin/zsh'))
      return { file: '/bin/zsh', args: ['-f', '-i'] };
    if (executable('/bin/bash'))
      return { file: '/bin/bash', args: ['--noprofile', '--norc', '-i'] };
    if (executable('/bin/sh')) return { file: '/bin/sh', args: ['-i'] };
  }
  throw new BadRequestException('系统终端不可用。');
}

// Interactive Droid accepts --settings, whereas --model belongs to droid exec.
function factorySettings(settings: ReturnType<typeof modelSettings>) {
  let dir: string | undefined;
  const cleanup = () => {
    if (!dir) return;
    try {
      unlinkSync(join(dir, 'settings.json'));
    } catch {
      /* File may already have been removed. */
    }
    try {
      rmdirSync(dir);
    } catch {
      /* Never remove anything else in the directory. */
    }
    dir = undefined;
  };
  try {
    dir = mkdtempSync(join(tmpdir(), 'agent-office-droid-'));
    const path = join(dir, 'settings.json');
    writeFileSync(path, JSON.stringify(settings), { flag: 'wx', mode: 0o600 });
    return { args: ['--settings', path], cleanup };
  } catch {
    cleanup();
    throw new BadRequestException(
      '无法创建 Factory 临时模型配置，请检查临时目录。',
    );
  }
}

/** Only the server's saved member and room determine the binary and working directory. */
export function resolveTerminalLaunch(
  room: RoomConfig,
  agent: AgentProfile,
  kind: 'agent' | 'shell',
): TerminalLaunch {
  const cwd = directory(room.folderPath);
  const context = { cwd, env: terminalEnvironment(room, agent, cwd) };
  if (kind === 'shell') {
    // Windows PowerShell must discover its own modules. A parent pwsh can
    // put an incompatible PSReadLine ahead of the Windows system version.
    if (process.platform === 'win32') {
      for (const key of Object.keys(context.env)) {
        if (key.toUpperCase() === 'PSMODULEPATH') delete context.env[key];
      }
    }
    return { ...context, ...shell() };
  }
  if (kind !== 'agent' || !CLI_PROVIDERS.includes(agent.provider))
    throw new BadRequestException('不支持的终端类型或成员引擎。');
  const settings = modelSettings(
    agent.provider,
    agent.model,
    agent.reasoningEffort,
  );
  const { model, reasoningEffort } = settings;
  if (agent.provider === 'factory') {
    const launch = cli('droid');
    if (!model && !reasoningEffort) return { ...context, ...launch };
    const { args, cleanup } = factorySettings(settings);
    return {
      ...context,
      file: launch.file,
      args: [...launch.args, ...args],
      cleanup,
    };
  }
  const { file, args } = cli(CLI_ENGINES[agent.provider].binary);
  if (model) args.push('--model', model);
  if (agent.provider === 'codex') {
    // Replace the project's lead credentials. Even a disabled entry needs a
    // transport when Codex has not yet trusted the workspace configuration.
    args.push(
      '-c',
      `mcp_servers.${ORCHESTRATOR_SERVER_NAME}={enabled=false,command=${JSON.stringify(process.execPath)}}`,
    );
    if (reasoningEffort)
      args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
  } else if (reasoningEffort) {
    args.push('--effort', reasoningEffort);
  }
  return { ...context, file, args };
}
