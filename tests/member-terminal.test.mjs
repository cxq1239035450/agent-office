import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const require = createRequire(
  new URL('../apps/server/package.json', import.meta.url),
);
const { WebSocket } = require('ws');
const cwd = fileURLToPath(new URL('..', import.meta.url));
const windows = process.platform === 'win32';

async function until(predicate, label, limit = 20000) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const result = predicate();
    if (result) return result;
    await delay(30);
  }
  assert.fail('Timed out awaiting ' + label);
}

// Only the fixed local OS shell is launched. All rooms, registry and files are disposable.
test(
  'embedded PTYs are authenticated, per member, reconnectable and independent from task dispatch',
  { timeout: 120000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agent-office-pty-'));
    const env = {
      ...process.env,
      PORT: '0',
      AGENT_OFFICE_DATA_DIR: root,
      AGENT_OFFICE_ELECTRON_HOST: '1',
    };
    delete env.AGENT_OFFICE_SERVER_URL;
    delete env.AGENT_OFFICE_SESSION_TOKEN;
    const server = spawn(
      process.execPath,
      [
        '--require',
        './tests/fixtures/local-only.cjs',
        process.env.AGENT_OFFICE_TEST_BUNDLE === '1'
          ? './apps/desktop/app-bundle/server/main.cjs'
          : './apps/server/dist/main.js',
      ],
      {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      },
    );
    server.stderr.resume();
    const sockets = [];
    const messages = [];
    server.on('message', (m) => messages.push(m));
    const exited = once(server, 'exit');
    t.after(async () => {
      for (const ws of sockets) ws.terminate();
      if (server.connected) server.send({ type: 'agent-office:shutdown' });
      const timer = setTimeout(() => server.kill(), 12000);
      await exited;
      clearTimeout(timer);
      rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    });

    const { url, terminalToken } = await until(
      () => messages.find((m) => m.type === 'agent-office:listening'),
      'server',
      60000,
    );
    const wsUrl = url.replace('http:', 'ws:') + '/ws/terminal';
    const health = await (await fetch(url + '/api/health?fast=1')).json();
    assert.ok(terminalToken && terminalToken !== health.sessionToken);
    const rooms = await (await fetch(url + '/api/rooms')).json();
    const room = rooms.find((r) => r.agents.length > 1);
    const [a, b] = room.agents;
    const base = {
      type: 'attach',
      roomId: room.id,
      agentId: a.id,
      token: terminalToken,
      cols: 100,
      rows: 26,
      kind: 'shell',
      mode: 'open',
    };
    async function bind(change = {}, expected = 'ready') {
      const ws = new WebSocket(wsUrl, { origin: url });
      sockets.push(ws);
      const frames = [];
      let text = '';
      const send = (frame) => ws.send(JSON.stringify(frame));
      ws.on('message', (data) => {
        const frame = JSON.parse(data);
        frames.push(frame);
        if (frame.type === 'data') text += frame.data;
      });
      await once(ws, 'open');
      send({ ...base, ...change });
      const first = await until(() => frames[0], 'first PTY frame');
      assert.equal(first.type, expected, first.message);
      return {
        ws,
        frames,
        first,
        send,
        text: () => text,
        input: (data) => send({ type: 'input', data: data + '\r' }),
      };
    }
    const foreign = new WebSocket(wsUrl, { origin: 'https://example.org' });
    const refused = await once(foreign, 'error');
    assert.match(refused[0].message, /401|403/);
    assert.equal(
      (await bind({ token: health.sessionToken }, 'error')).first.code,
      'auth',
    );
    assert.equal(
      (await bind({ agentId: 'absent' }, 'error')).first.code,
      'missing',
    );
    assert.equal(
      (await bind({ mode: 'resume' }, 'error')).first.code,
      'missing',
    );
    assert.equal((await bind({ rows: 99999 }, 'error')).first.code, 'invalid');
    assert.equal(
      (await bind({ kind: 'custom' }, 'error')).first.code,
      'invalid',
    );
    assert.equal(messages.length, 1);

    const one = await bind();
    assert.equal(one.first.reused, false);
    const two = await bind({ agentId: b.id });
    assert.notEqual(one.first.sessionId, two.first.sessionId);
    await until(() => messages.some((m) => m.count === 2), 'two live PTYs');
    one.send({ type: 'resize', cols: 110, rows: 32 });
    one.input(
      windows
        ? "$memberMarker='alive'; Write-Output ('one-' + $memberMarker)"
        : 'memberMarker=alive; echo one-$memberMarker',
    );
    two.input(
      windows ? "Write-Output ('two-' + 'isolated')" : "echo two-''isolated",
    );
    await until(
      () =>
        one.text().includes('one-alive') && two.text().includes('two-isolated'),
      'independent shell output',
    );
    assert.doesNotMatch(two.text(), /one-alive/);
    assert.doesNotMatch(one.text(), /two-isolated/);
    one.ws.close();
    await once(one.ws, 'close');
    assert.equal(
      (await bind({ mode: 'resume', sessionId: two.first.sessionId }, 'error'))
        .first.code,
      'missing',
    );
    const resumed = await bind({
      mode: 'resume',
      sessionId: one.first.sessionId,
    });
    assert.equal(resumed.first.sessionId, one.first.sessionId);
    assert.equal(resumed.first.reused, true);
    assert.equal(resumed.first.cols, 110);
    assert.match(resumed.first.screen, /one-alive/);
    assert.doesNotMatch(resumed.first.screen, /two-isolated/);
    resumed.input(
      windows
        ? "Write-Output ('still-' + $memberMarker)"
        : 'echo still-$memberMarker',
    );
    await until(
      () => resumed.text().includes('still-alive'),
      'same shell variables',
    );

    const takeover = await bind({ kind: 'agent' });
    assert.equal(takeover.first.kind, 'shell');
    assert.equal(takeover.first.sessionId, one.first.sessionId);
    await until(
      () => resumed.frames.some((f) => f.code === 'replaced'),
      'old renderer detached',
    );
    assert.equal(
      (await bind({ mode: 'resume', sessionId: one.first.sessionId }, 'error'))
        .first.code,
      'replaced',
    );
    takeover.send({ type: 'stop' });
    await until(
      () => takeover.frames.some((f) => f.type === 'exit'),
      'explicit stop',
    );
    assert.equal(
      (await bind({ mode: 'resume' }, 'error')).first.code,
      'missing',
    );
    const snapshot = await (await fetch(url + '/api/snapshot')).json();
    assert.deepEqual(snapshot.tasks, []);
    const response = await fetch(
      url + '/api/rooms/' + room.id + '/agents/' + b.id,
      {
        method: 'DELETE',
        headers: { 'X-Agent-Office-Token': health.sessionToken },
      },
    );
    assert.equal(response.ok, true);
    await until(
      () =>
        two.frames.some((f) => f.type === 'exit') &&
        messages.at(-1).count === 0,
      'member removal stopped the last PTY',
    );
    const reopened = await bind();
    assert.notEqual(reopened.first.sessionId, one.first.sessionId);
    reopened.input('exit');
    await until(
      () => reopened.frames.some((f) => f.type === 'exit'),
      'natural shell exit',
    );
  },
);
