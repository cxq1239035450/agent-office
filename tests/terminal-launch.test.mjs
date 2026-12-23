import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

const require = createRequire(import.meta.url);
const safety = require('../apps/server/dist/common/fs-safety.js');
const {
  resolveTerminalLaunch,
} = require('../apps/server/dist/terminal/terminal-launch.js');

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'terminal launch & '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const room = { id: 'room', folderPath: root };
  const agent = {
    id: 'seat',
    provider: 'codex',
    model: 'model-1',
    reasoningEffort: 'medium',
    roleType: 'lead',
    instructions: 'Do not inject this into an interactive terminal',
  };
  const resolve = t.mock.method(safety, 'resolveSafeCliBinary', () => ({
    command: process.execPath,
    useShell: false,
  }));
  t.mock.method(safety, 'buildEnvWithGit', () => ({
    Path: 'preserved-path',
    PSModulePath: 'parent-module-path',
    HOME: root,
    CODEX_HOME: root,
    CODEX_THREAD_ID: 'private',
    CODEX_MCP_PARENT_BINDING: 'private',
    AGENT_OFFICE_SESSION_TOKEN: 'private',
    Agent_Office_Role: 'lead',
    AGENT_OFFICE_ROOM_ID: 'previous-room',
    AGENT_OFFICE_TASK_ID: 'private',
    ELECTRON_RUN_AS_NODE: '1',
    Node_Options: 'private',
    NODE_CHANNEL_FD: 'private',
  }));
  return { room, agent, resolve };
}

test('terminal launches the configured interactive provider without inheriting dispatch authority', (t) => {
  const { room, agent, resolve } = setup(t);
  const codex = resolveTerminalLaunch(room, agent, 'agent');
  assert.equal(codex.file, process.execPath);
  assert.equal(codex.cwd, realpathSync.native(room.folderPath));
  assert.deepEqual(codex.args, [
    '--model',
    'model-1',
    '-c',
    `mcp_servers.agent-office-orchestrator={enabled=false,command=${JSON.stringify(process.execPath)}}`,
    '-c',
    'model_reasoning_effort="medium"',
  ]);
  assert.deepEqual(codex.env, {
    Path: 'preserved-path',
    PSModulePath: 'parent-module-path',
    HOME: room.folderPath,
    CODEX_HOME: room.folderPath,
    AGENT_OFFICE_ROOM_ID: room.id,
    AGENT_OFFICE_AGENT_ID: agent.id,
    PWD: codex.cwd,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  });
  const agy = resolveTerminalLaunch(
    room,
    { ...agent, provider: 'antigravity' },
    'agent',
  );
  assert.deepEqual(agy.args, ['--model', 'model-1', '--effort', 'medium']);
  assert.deepEqual(
    resolve.mock.calls.map((call) => call.arguments[0]),
    ['codex', 'agy'],
  );
});

test('Factory per-session settings are isolated and cleanup removes only the owned file', (t) => {
  const { room, agent, resolve } = setup(t);
  const config = { ...agent, provider: 'factory' };
  const first = resolveTerminalLaunch(room, config, 'agent');
  t.after(() => first.cleanup?.());
  const second = resolveTerminalLaunch(room, config, 'agent');
  t.after(() => second.cleanup?.());
  assert.equal(resolve.mock.calls[0].arguments[0], 'droid');
  assert.equal(first.args[0], '--settings');
  assert.notEqual(first.args[1], second.args[1]);
  assert.deepEqual(JSON.parse(readFileSync(first.args[1], 'utf8')), {
    model: 'model-1',
    reasoningEffort: 'medium',
  });
  first.cleanup();
  first.cleanup();
  assert.equal(existsSync(dirname(first.args[1])), false);
  assert.ok(existsSync(second.args[1]));
  const native = resolveTerminalLaunch(
    room,
    { ...config, model: undefined, reasoningEffort: undefined },
    'agent',
  );
  assert.deepEqual(native.args, []);
  assert.equal(native.cleanup, undefined);
});

test('system shell uses a fixed executable and never receives model, prompt or authority arguments', (t) => {
  const { room, agent, resolve } = setup(t);
  const shell = resolveTerminalLaunch(
    room,
    { ...agent, model: '--bad-flag' },
    'shell',
  );
  assert.equal(resolve.mock.callCount(), 0);
  if (process.platform === 'win32')
    assert.equal(shell.env.PSModulePath, undefined);
  assert.ok(isAbsolute(shell.file));
  assert.match(shell.file, /(?:powershell\.exe|\/bin\/(?:bash|zsh|sh))$/i);
  assert.doesNotMatch(
    JSON.stringify(shell),
    /private|bad-flag|AGENT_OFFICE_ROLE|inject this/,
  );
});

test('invalid launch settings, executable paths, and missing workspace directories are rejected', (t) => {
  const { room, agent, resolve } = setup(t);
  const bad = (fn) => assert.throws(fn, (error) => error.getStatus() === 400);
  bad(() => resolveTerminalLaunch(room, agent, 'unknown'));
  bad(() =>
    resolveTerminalLaunch(room, { ...agent, provider: 'other' }, 'agent'),
  );
  bad(() =>
    resolveTerminalLaunch(room, { ...agent, model: '--untrusted' }, 'agent'),
  );
  bad(() =>
    resolveTerminalLaunch(
      room,
      { ...agent, reasoningEffort: '--untrusted' },
      'agent',
    ),
  );
  bad(() =>
    resolveTerminalLaunch({ ...room, folderPath: '.' }, agent, 'shell'),
  );
  bad(() =>
    resolveTerminalLaunch(
      { ...room, folderPath: process.execPath },
      agent,
      'agent',
    ),
  );
  bad(() =>
    resolveTerminalLaunch(
      { ...room, folderPath: join(room.folderPath, 'missing') },
      agent,
      'agent',
    ),
  );
  resolve.mock.mockImplementation(() => ({
    command: './codex.exe',
    useShell: false,
  }));
  bad(() => resolveTerminalLaunch(room, agent, 'agent'));
});

if (process.platform === 'win32') {
  test('npm shim is resolved as a Node entry, unknown batch launchers never use cmd.exe', (t) => {
    const { room, agent, resolve } = setup(t);
    const shim = join(room.folderPath, 'codex.cmd');
    const entry = join(
      room.folderPath,
      'node_modules',
      '@openai',
      'codex',
      'bin',
      'codex.js',
    );
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, '');
    writeFileSync(join(room.folderPath, 'node.exe'), '');
    writeFileSync(
      shim,
      '"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    );
    resolve.mock.mockImplementation(() => ({ command: shim, useShell: true }));
    const launch = resolveTerminalLaunch(room, agent, 'agent');
    assert.equal(launch.file, join(room.folderPath, 'node.exe'));
    assert.equal(launch.args[0], entry);
    writeFileSync(shim, 'echo unrecognized shim');
    assert.throws(() => resolveTerminalLaunch(room, agent, 'agent'), /未找到/);
  });
}
