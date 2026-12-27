import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from '../apps/web/node_modules/vite/dist/node/index.js';

const webRequire = createRequire(
  new URL('../apps/web/package.json', import.meta.url),
);
const { createElement } = webRequire('react');
const { renderToStaticMarkup } = webRequire('react-dom/server');
const server = await createServer({
  root: fileURLToPath(new URL('../apps/web/', import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
  esbuild: { jsx: 'automatic' },
  logLevel: 'silent',
});
after(() => server.close());
const { EngineDiagnostics } = await server.ssrLoadModule(
  '/src/components/EngineDiagnostics.tsx',
);
const { api } = await server.ssrLoadModule('/src/api/client.ts');
const render = (props) =>
  renderToStaticMarkup(
    createElement(EngineDiagnostics, {
      provider: 'factory',
      tasks: [],
      ...props,
    }),
  );

test('an explicit health refresh retries login, tolerates a broken peer, and strips private CLI output', async (t) => {
  const { RuntimeService } =
    await import('../apps/server/dist/runtime/runtime.service.js');
  const { RoomsController } =
    await import('../apps/server/dist/rooms/rooms.controller.js');
  const runtime = new RuntimeService(
    {},
    { onStateChange() {} },
    {},
    {},
    {},
    {},
  );
  t.after(() => runtime.onModuleDestroy());
  const controller = new RoomsController({}, runtime, {}, {});
  let attempts = 0;
  runtime.setAdapter('codex', {
    provider: 'codex',
    async checkAvailable() {
      throw Error('https://private/?token=secret');
    },
  });
  runtime.setAdapter('antigravity', {
    provider: 'antigravity',
    async checkAvailable() {
      return ++attempts === 1
        ? { available: false, reason: '尚未登录 https://private/?token=secret' }
        : { available: true };
    },
  });
  runtime.setAdapter('claude', {
    provider: 'claude',
    async checkAvailable() {
      return {
        available: true,
        version: '2.1.0 (Claude Code)',
        models: [{ id: 'sonnet', label: 'Claude Sonnet' }],
      };
    },
  });
  runtime.setAdapter('factory', {
    provider: 'factory',
    async checkAvailable() {
      return {
        available: true,
        version: 'Droid v1.2.3\nhttps://private/?token=secret',
        defaultModel: 'https://private/',
        models: [
          {
            id: 'model',
            label: 'Custom',
            apiKey: 'secret',
            baseUrl: 'https://private/',
          },
          { id: 'model-b', label: 'https://private/?token=secret' },
        ],
      };
    },
  });
  await controller.health('1');
  assert.equal(
    attempts,
    0,
    'a fast token check must not launch the local engines',
  );
  const first = await controller.health();
  assert.equal(first.providers.codex.diagnostic, 'error');
  assert.equal(first.providers.antigravity.diagnostic, 'login_required');
  assert.equal(first.providers.claude.diagnostic, 'detected');
  assert.equal(first.providers.claude.models[0].id, 'sonnet');
  assert.equal(first.providers.factory.diagnostic, 'detected');
  assert.equal(first.providers.factory.version, 'v1.2.3');
  assert.equal(first.providers.factory.models[1].label, 'model-b');
  assert.ok(Number.isFinite(Date.parse(first.providers.factory.checkedAt)));
  assert.doesNotMatch(JSON.stringify(first.providers), /private|secret/);
  assert.equal(
    (await controller.health()).providers.antigravity.available,
    false,
  );
  assert.equal(attempts, 1);

  // Route the UI's refresh through the real controller and cache, substituting only transport and adapters.
  t.mock.method(globalThis, 'fetch', async (url) => {
    const query = new URL(url, 'http://localhost').searchParams;
    return Response.json(
      await controller.health(query.get('fast'), query.get('refresh')),
    );
  });
  const [updated, coalesced] = await Promise.all([
    api.getHealth(true),
    api.getHealth(true),
  ]);
  assert.equal(updated.providers.antigravity.available, true);
  assert.equal(coalesced.providers.antigravity.diagnostic, 'detected');
  assert.equal(attempts, 2);
});

test('a detected CLI does not claim verified credentials; task summaries never include raw logs', () => {
  const health = {
    ok: true,
    sessionToken: 'private',
    providers: {
      factory: {
        available: true,
        diagnostic: 'detected',
        models: [{ id: 'custom:1', label: 'Local model' }],
      },
    },
  };
  const tasks = [
    {
      provider: 'factory',
      status: 'failed',
      completedAt: '2026-10-19T00:00:00Z',
      error: 'timeout secret',
    },
    {
      provider: 'factory',
      status: 'failed',
      completedAt: '2026-10-18T00:00:00Z',
      error: '登录已失效',
    },
    {
      provider: 'codex',
      status: 'failed',
      completedAt: '2026-10-20T00:00:00Z',
      error: '网络',
    },
    {
      provider: 'factory',
      status: 'completed',
      completedAt: '2026-10-17T00:00:00Z',
      prompt: 'private',
    },
  ];
  const html = render({ health, tasks });
  assert.match(html, /已检测到 CLI/);
  assert.match(html, /未验证/);
  assert.match(html, /Local model/);
  assert.match(html, /超时/);
  assert.doesNotMatch(html, /网络异常|登录异常|secret|private|暂无记录/);
  const preview = render({ health, tasks, preview: true });
  assert.match(preview, /disabled/);
  assert.doesNotMatch(preview, /超时/);
});

test('the dialog distinguishes an outdated backend, missing CLI, expired login and a disconnected server', () => {
  assert.match(render({ health: { providers: {} } }), /后端未返回此引擎/);
  assert.match(
    render({ health: { providers: { factory: { available: false } } } }),
    /CLI 不可用/,
  );
  const health = {
    providers: { factory: { available: false, diagnostic: 'login_required' } },
  };
  assert.match(render({ health }), /需要登录/);
  const offline = render({ health, healthFailed: true });
  assert.match(offline, /后端连接失败/);
  assert.doesNotMatch(offline, /需要登录/);
});
