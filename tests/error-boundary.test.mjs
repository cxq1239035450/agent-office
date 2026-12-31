/** Error boundaries cannot catch during server rendering, so cover their state rules and fallback. */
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
const { ErrorBoundary, ErrorFallback } = await server.ssrLoadModule(
  '/src/components/ErrorBoundary.tsx',
);

test('a healthy area renders unchanged inside its boundary', () => {
  const html = renderToStaticMarkup(
    createElement(
      ErrorBoundary,
      { label: '侧栏', area: 'sidebar' },
      createElement('nav', null, '工作区'),
    ),
  );
  assert.equal(html, '<nav>工作区</nav>');
});

test('a caught error is kept until the reset key changes', () => {
  const caught = ErrorBoundary.getDerivedStateFromError(new Error('boom'));
  assert.equal(caught.error.message, 'boom');
  // Non-Error throws still produce a displayable error.
  assert.equal(
    ErrorBoundary.getDerivedStateFromError('plain text').error.message,
    'plain text',
  );
  const state = { error: caught.error, resetKey: 'room-a' };
  assert.equal(
    ErrorBoundary.getDerivedStateFromProps({ resetKey: 'room-a' }, state),
    null,
  );
  assert.deepEqual(
    ErrorBoundary.getDerivedStateFromProps({ resetKey: 'room-b' }, state),
    { error: null, resetKey: 'room-b' },
  );
});

test('the fallback names the failed area, keeps its shell slot and bounds the error text', () => {
  const panel = renderToStaticMarkup(
    createElement(ErrorFallback, {
      label: '任务面板',
      area: 'inspector',
      error: new Error('x'.repeat(600)),
      onRetry() {},
    }),
  );
  assert.match(panel, /role="alert"/);
  assert.match(panel, /data-area="inspector"/);
  assert.match(panel, /「任务面板」暂时无法显示/);
  assert.match(panel, /其他区域不受影响/);
  assert.match(panel, />重试</);
  assert.equal(
    panel.match(/x+/g).sort((a, b) => b.length - a.length)[0].length,
    240,
  );

  const toast = renderToStaticMarkup(
    createElement(ErrorFallback, {
      label: '任务详情',
      variant: 'toast',
      error: new Error('<img src=x onerror=alert(1)>'),
      onRetry() {},
    }),
  );
  assert.match(toast, />关闭</);
  assert.doesNotMatch(toast, /<img/);

  const page = renderToStaticMarkup(
    createElement(ErrorFallback, {
      label: '应用',
      variant: 'page',
      error: new Error(''),
      onRetry() {},
    }),
  );
  assert.match(page, /界面出错了/);
  assert.match(page, />重新加载</);
});
