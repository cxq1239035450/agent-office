import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

async function withTimeout(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class Office {
  constructor(browserName) {
    this.root = mkdtempSync(
      join(tmpdir(), 'agent-office-e2e-' + browserName + '-'),
    );
    this.folderPath = join(this.root, 'project');
    mkdirSync(this.folderPath);
  }
  async start({
    environment = process.env,
    preload = ['tests/fixtures/local-only.cjs', 'tests/e2e/engine.cjs'],
  } = {}) {
    const env = {
      ...environment,
      PORT: '0',
      AGENT_OFFICE_LAN: '0',
      AGENT_OFFICE_DATA_DIR: join(this.root, 'data'),
      AGENT_OFFICE_WEB_DIST: resolve('apps/web/dist'),
      OFFICE_E2E_ROOT: this.root,
    };
    for (const name of [
      'AGENT_OFFICE_SERVER_URL',
      'AGENT_OFFICE_SESSION_TOKEN',
      'AGENT_OFFICE_ELECTRON_HOST',
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
    ])
      delete env[name];
    this.child = spawn(
      process.execPath,
      [
        ...preload.flatMap((path) => ['--require', resolve(path)]),
        resolve('apps/server/dist/main.js'),
      ],
      { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    let stderr = '';
    this.child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-1600);
    });
    this.done = once(this.child, 'exit');
    const [ready] = await withTimeout(
      Promise.race([
        once(this.child, 'message'),
        this.done.then(([code]) => {
          throw new Error('Server stopped (' + code + '): ' + stderr);
        }),
      ]),
      15000,
      'Server startup timeout',
    );
    this.url = ready.url;
    this.token = (await this.api('/health?fast=1')).sessionToken;
  }
  async stop() {
    if (!this.child) return;
    if (this.child.connected)
      this.child.send({ type: 'agent-office:shutdown' });
    try {
      await withTimeout(this.done, 8000, 'Server shutdown timeout');
    } finally {
      if (this.child.exitCode === null && this.child.signalCode === null) {
        this.child.kill('SIGKILL');
        await this.done;
      }
    }
  }
  async dispose() {
    try {
      await this.stop();
    } finally {
      rmSync(this.root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    }
  }
  async api(path, body) {
    const response = await fetch(this.url + '/api' + path, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: {
        'Content-Type': 'application/json',
        ...(this.token ? { 'X-Agent-Office-Token': this.token } : {}),
      },
      signal: AbortSignal.timeout(body?.async === false ? 45000 : 10000),
    });
    if (!response.ok)
      throw new Error(
        path +
          ' (' +
          response.status +
          '): ' +
          (await response.text()).slice(0, 400),
      );
    return response.json();
  }
  async createRoom() {
    return this.api('/rooms', {
      name: '示例项目',
      folderPath: this.folderPath,
      leadProvider: 'claude',
      leadModel: 'sonnet',
    });
  }
  async dispatch(room, prompt, agentId = room.leadAgentId, options = {}) {
    return (
      await this.api('/rooms/' + room.id + '/agents/' + agentId + '/dispatch', {
        prompt,
        async: true,
        ...options,
      })
    ).task;
  }
  async tasks(room) {
    return this.api('/rooms/' + room.id + '/tasks');
  }
  async task(record) {
    return this.api('/rooms/' + record.roomId + '/tasks/' + record.id);
  }
  git() {
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: this.folderPath,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: resolve('tests/fixtures/isolated.gitconfig'),
        },
      });
    git('init', '-q');
    git('config', 'user.email', 'office@example.invalid');
    git('config', 'user.name', 'Office E2E');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(this.folderPath, 'example.txt'), 'before\n');
    git('add', 'example.txt');
    git('commit', '-qm', 'first');
  }
}
