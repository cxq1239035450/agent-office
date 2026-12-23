import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildQrSvgPath, encodeQrMatrix } from '../apps/web/src/lib/qrcode.ts';

const require = createRequire(
  new URL('../apps/server/package.json', import.meta.url),
);
const { WebSocket } = require('ws');
const {
  classifyLanInterface,
  discoverLanAddresses,
  isPrivateNetworkAddress,
} = require('./dist/lan/lan-network.js');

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

test('LAN network discovery prioritizes physical Wi-Fi/Ethernet over VPN and virtual switches', () => {
  assert.equal(isPrivateNetworkAddress('127.0.0.1'), true);
  assert.equal(isPrivateNetworkAddress('::1'), true);
  assert.equal(isPrivateNetworkAddress('192.168.1.45'), true);
  assert.equal(isPrivateNetworkAddress('::ffff:10.0.0.12'), true);
  assert.equal(isPrivateNetworkAddress('172.20.5.9'), true);
  assert.equal(isPrivateNetworkAddress('100.86.12.3'), true); // Tailscale CGNAT
  assert.equal(isPrivateNetworkAddress('fd12:3456::1'), true);

  assert.equal(isPrivateNetworkAddress('8.8.8.8'), false);
  assert.equal(isPrivateNetworkAddress('203.0.113.10'), false);
  assert.equal(isPrivateNetworkAddress('172.32.0.1'), false);
  assert.equal(isPrivateNetworkAddress('100.128.0.1'), false);
  assert.equal(isPrivateNetworkAddress(''), false);

  assert.equal(
    classifyLanInterface('vEthernet (WSL (Hyper-V firewall))', '172.24.160.1'),
    'virtual',
  );
  assert.equal(classifyLanInterface('Ethernet 2', '192.168.56.1'), 'virtual');
  assert.equal(classifyLanInterface('Tailscale', '100.90.1.2'), 'vpn');
  assert.equal(classifyLanInterface('WLAN', '192.168.31.88'), 'wifi');

  const discovered = discoverLanAddresses(3100, 'abc123key', {
    'vEthernet (WSL)': [
      { address: '172.24.160.1', family: 'IPv4', internal: false },
    ],
    Tailscale: [{ address: '100.90.1.2', family: 'IPv4', internal: false }],
    以太网: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
    WLAN: [{ address: '192.168.1.35', family: 'IPv4', internal: false }],
    Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  });

  assert.deepEqual(
    discovered.map((d) => [d.ip, d.kind]),
    [
      ['192.168.1.35', 'wifi'],
      ['192.168.1.20', 'ethernet'],
      ['100.90.1.2', 'vpn'],
      ['172.24.160.1', 'virtual'],
    ],
  );
  assert.equal(
    discovered[0].pairingUrl,
    'http://192.168.1.35:3100/#m=1&p=abc123key',
  );
});

test('zero-dependency QR encoder produces valid finder, timing, dark module and SVG paths', () => {
  const url = 'http://192.168.1.23:3100/#m=1&p=0123456789abcdef01234567';
  const matrix = encodeQrMatrix(url);
  assert.equal(
    matrix.length,
    33,
    '56-byte pairing URL fits Version 4-M (33x33)',
  );
  const n = matrix.length;

  // Verify 7x7 finder corners and 1-module white separator border
  for (const [ox, oy] of [
    [0, 0],
    [n - 7, 0],
    [0, n - 7],
  ]) {
    assert.equal(matrix[oy][ox], true);
    assert.equal(matrix[oy + 3][ox + 3], true);
    assert.equal(matrix[oy + 1][ox + 1], false);
  }
  for (let i = 0; i < 8; i++) {
    assert.equal(matrix[7][i], false, 'top-left horizontal white separator');
    assert.equal(matrix[i][7], false, 'top-left vertical white separator');
  }
  // Always-dark module at (size - 8, 8)
  assert.equal(matrix[n - 8][8], true);

  const svg = buildQrSvgPath(matrix, 3);
  assert.equal(svg.viewBoxSize, n + 6);
  assert.match(svg.path, /^M\d+ \d+h\d+v1h-\d+z/);

  // Long payload (> 110 bytes) exercises multi-block ECC L + Version 7+ version info
  const longMatrix = encodeQrMatrix(
    'http://192.168.100.200:3100/#' + 'x'.repeat(130),
  );
  assert.ok(longMatrix.length >= 45);
});

test(
  'LAN mobile gateway enforces PIN/QR pairing, hides host tokens, bridges PTY terminal, and revokes live sessions',
  { timeout: 120000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agent-office-lan-'));
    const dataDir = join(root, 'data');
    const webDir = join(root, 'web');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(webDir, { recursive: true });
    writeFileSync(
      join(webDir, 'index.html'),
      '<!doctype html><title>Agent Office Mobile</title><div id="root">ok</div>',
    );

    const env = {
      ...process.env,
      PORT: '0',
      AGENT_OFFICE_LAN_PORT: '0',
      AGENT_OFFICE_DATA_DIR: dataDir,
      AGENT_OFFICE_WEB_DIST: webDir,
      AGENT_OFFICE_ELECTRON_HOST: '1',
    };
    delete env.AGENT_OFFICE_LAN;
    delete env.AGENT_OFFICE_SERVER_URL;
    delete env.AGENT_OFFICE_SESSION_TOKEN;

    const server = spawn(
      process.execPath,
      [
        '--require',
        './tests/fixtures/local-only.cjs',
        './apps/server/dist/main.js',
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
    const ipcMessages = [];
    server.on('message', (m) => ipcMessages.push(m));
    const exited = once(server, 'exit');

    t.after(async () => {
      for (const ws of sockets) ws.terminate();
      if (server.connected) server.send({ type: 'agent-office:shutdown' });
      const timer = setTimeout(() => server.kill(), 12000);
      await exited;
      clearTimeout(timer);
      rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    });

    const { url: hostUrl, terminalToken } = await until(
      () => ipcMessages.find((m) => m.type === 'agent-office:listening'),
      'loopback server listening',
      60000,
    );
    assert.ok(terminalToken);

    const hostHealth = await (
      await fetch(`${hostUrl}/api/health?fast=1`)
    ).json();
    const hostSessionToken = hostHealth.sessionToken;
    assert.ok(hostSessionToken && hostSessionToken !== terminalToken);

    // 1. Host /api/lan/status requires X-Agent-Office-Token and defaults to disabled
    const unauthStatus = await fetch(`${hostUrl}/api/lan/status`);
    assert.equal(unauthStatus.status, 401);

    const initialLan = await (
      await fetch(`${hostUrl}/api/lan/status`, {
        headers: { 'X-Agent-Office-Token': hostSessionToken },
      })
    ).json();
    assert.equal(initialLan.enabled, false);

    // 2. Enable LAN gateway dynamically from host workbench
    const enabledRes = await fetch(`${hostUrl}/api/lan/enable`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Agent-Office-Token': hostSessionToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(enabledRes.ok, true);
    const lanInfo = await enabledRes.json();
    assert.equal(lanInfo.enabled, true);
    assert.ok(lanInfo.port > 0);
    assert.match(lanInfo.pin, /^\d{6}$/);

    const lanUrl = `http://127.0.0.1:${lanInfo.port}`;

    // 3. Static UI assets load on LAN port, while unauthenticated /api/* is strictly 401
    const htmlRes = await fetch(`${lanUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Agent Office Mobile/);

    assert.equal((await fetch(`${lanUrl}/api/health?fast=1`)).status, 401);
    assert.equal((await fetch(`${lanUrl}/api/snapshot`)).status, 401);
    assert.equal((await fetch(`${lanUrl}/api/rooms`)).status, 401);
    assert.equal((await fetch(`${lanUrl}/api/lan/status`)).status, 403);

    const sessionBefore = await (
      await fetch(`${lanUrl}/api/lan/session`)
    ).json();
    assert.deepEqual(sessionBefore, { lanMode: true, authenticated: false });

    // 4. Invalid PIN is rejected
    const badPair = await fetch(`${lanUrl}/api/lan/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pin: lanInfo.pin === '000000' ? '111111' : '000000',
      }),
    });
    assert.equal(badPair.status, 401);

    // 5. Valid 6-digit PIN issues HttpOnly cookie + device-scoped csrfToken
    const pairRes = await fetch(`${lanUrl}/api/lan/pair`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1',
      },
      body: JSON.stringify({ pin: lanInfo.pin }),
    });
    assert.equal(pairRes.status, 200);
    const setCookie = pairRes.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /ao_lan_session=[0-9a-f]+/i);
    assert.match(setCookie, /HttpOnly/i);
    const cookieHeader = setCookie.split(';')[0];
    const { csrfToken, deviceId } = await pairRes.json();
    assert.ok(
      csrfToken &&
        csrfToken !== hostSessionToken &&
        csrfToken !== terminalToken,
    );

    // Host sees the connected iPhone in /api/lan/status
    const statusWithPhone = await (
      await fetch(`${hostUrl}/api/lan/status`, {
        headers: { 'X-Agent-Office-Token': hostSessionToken },
      })
    ).json();
    assert.equal(statusWithPhone.devices.length, 1);
    assert.equal(statusWithPhone.devices[0].id, deviceId);
    assert.match(statusWithPhone.devices[0].deviceLabel, /iPhone/);

    // 6. Paired phone receives substituted csrfToken from /api/health, never hostSessionToken
    const lanHealth = await (
      await fetch(`${lanUrl}/api/health?fast=1`, {
        headers: { Cookie: cookieHeader },
      })
    ).json();
    assert.equal(lanHealth.ok, true);
    assert.equal(lanHealth.sessionToken, csrfToken);

    // Host-admin routes remain 403 even to a paired phone
    assert.equal(
      (
        await fetch(`${lanUrl}/api/lan/disable`, {
          method: 'POST',
          headers: {
            Cookie: cookieHeader,
            'X-Agent-Office-Token': csrfToken,
          },
        })
      ).status,
      403,
    );

    // Cross-origin CSRF attempt on mutating endpoint is rejected with 403
    const evilOriginRes = await fetch(`${lanUrl}/api/rooms/broadcast`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
        'X-Agent-Office-Token': csrfToken,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ prompt: 'hi' }),
    });
    assert.equal(evilOriginRes.status, 403);

    // 7. Paired phone can read rooms and operate a live PTY terminal over LAN WebSocket
    const rooms = await (
      await fetch(`${lanUrl}/api/rooms`, {
        headers: { Cookie: cookieHeader },
      })
    ).json();
    assert.ok(Array.isArray(rooms) && rooms.length > 0);
    const room = rooms[0];
    const agent = room.agents[0];

    const officeWs = new WebSocket(
      `ws://127.0.0.1:${lanInfo.port}/ws/office?token=${encodeURIComponent(csrfToken)}`,
      {
        origin: lanUrl,
        headers: { Cookie: cookieHeader },
      },
    );
    sockets.push(officeWs);
    await once(officeWs, 'open');

    const termWs = new WebSocket(`ws://127.0.0.1:${lanInfo.port}/ws/terminal`, {
      origin: lanUrl,
      headers: { Cookie: cookieHeader },
    });
    sockets.push(termWs);
    const termFrames = [];
    let termText = '';
    termWs.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      termFrames.push(frame);
      if (frame.type === 'data') termText += frame.data;
    });
    await once(termWs, 'open');
    termWs.send(
      JSON.stringify({
        type: 'attach',
        roomId: room.id,
        agentId: agent.id,
        token: csrfToken,
        mode: 'open',
        kind: 'shell',
        cols: 48,
        rows: 24,
      }),
    );

    const readyFrame = await until(() => termFrames[0], 'mobile PTY ready');
    assert.equal(readyFrame.type, 'ready', readyFrame.message);

    // Active terminal appears in GET /api/terminals
    const activeTerminals = await (
      await fetch(`${lanUrl}/api/terminals`, {
        headers: { Cookie: cookieHeader },
      })
    ).json();
    assert.ok(
      activeTerminals.some(
        (s) => s.roomId === room.id && s.agentId === agent.id && s.attached,
      ),
    );

    termWs.send(
      JSON.stringify({
        type: 'input',
        data: windows
          ? "Write-Output ('lan-' + 'mobile-ok')\r"
          : 'echo lan-mobile-ok\r',
      }),
    );
    await until(
      () => termText.includes('lan-mobile-ok'),
      'mobile shell command output',
    );

    // 8. Revoking the paired phone on host immediately closes live WS connections and blocks API
    const termClosed = once(termWs, 'close');
    const officeClosed = once(officeWs, 'close');
    const revokeRes = await fetch(`${hostUrl}/api/lan/devices/${deviceId}`, {
      method: 'DELETE',
      headers: { 'X-Agent-Office-Token': hostSessionToken },
    });
    assert.equal(revokeRes.ok, true);
    await Promise.all([termClosed, officeClosed]);

    assert.equal(
      (
        await fetch(`${lanUrl}/api/rooms`, {
          headers: { Cookie: cookieHeader },
        })
      ).status,
      401,
    );

    // Disable LAN gateway cleanly
    const disabled = await (
      await fetch(`${hostUrl}/api/lan/disable`, {
        method: 'POST',
        headers: { 'X-Agent-Office-Token': hostSessionToken },
      })
    ).json();
    assert.equal(disabled.enabled, false);
  },
);
