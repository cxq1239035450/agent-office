import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from '../apps/web/node_modules/vite/dist/node/index.js';
import {
  isOfficeAlert,
  normalizeAlertPreferences,
} from '../packages/shared/dist/index.js';

const vite = await createServer({
  root: fileURLToPath(new URL('../apps/web/', import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
  logLevel: 'silent',
});
after(() => vite.close());
const { officeAlerts, newAlerts, rememberAlerts, shouldNotify } =
  await vite.ssrLoadModule('/src/components/officeAlerts.ts');
const { assignmentOutcome } = await vite.ssrLoadModule(
  '/src/components/taskPresentation.ts',
);
const task = (id, status, extra = {}) => ({
  id,
  status,
  roomId: 'r',
  agentId: 'a',
  prompt: 'confidential',
  createdAt: 't0',
  heartbeatAt: 't1',
  ...extra,
});
const alerts = (tasks, approvals = []) => officeAlerts({ tasks, approvals });

test('aggregate approvals across rooms and expose only typed IDs to the notification transport', () => {
  const entries = alerts(
    [
      task('done', 'completed'),
      task('bad', 'failed'),
      task('paused', 'interrupted'),
      task('delay', 'stalled'),
    ],
    [
      {
        status: 'pending',
        roomId: 'other',
        id: 'p',
        taskId: 'hidden',
        question: 'confidential',
      },
      { status: 'rejected', roomId: 'r', id: 'q' },
    ],
  );
  assert.deepEqual(
    entries.map((e) => e.alert.kind),
    ['approval', 'completed', 'failed', 'interrupted', 'failed'],
  );
  assert.equal(entries[0].alert.roomId, 'other');
  for (const { alert } of entries) {
    assert.ok(isOfficeAlert(alert));
    assert.doesNotMatch(JSON.stringify(alert), /confidential/);
  }
});
test('ignore merged, cancelled and internal decisions and block incomplete quality verdicts', () => {
  const entries = alerts([
    task('done', 'completed', { mergedAt: 'today' }),
    task('abort', 'cancelled'),
    task('rewrite', 'interrupted', { reworkOf: 'subject' }),
    task('stage', 'interrupted', { collaboration: { step: {} } }),
    task('review', 'failed', { reviewOf: 'subject' }),
    task('subject', 'completed', {
      review: { status: 'passed', updatedAt: 'a' },
    }),
    task('reviewing', 'completed', { review: { status: 'reviewing' } }),
  ]);
  assert.deepEqual(
    entries.map((e) => e.alert.kind),
    ['review'],
  );
  assert.equal(entries[0].alert.taskId, 'subject');
});
test('a goal cannot report completion while its assignment is interrupted', () => {
  const parent = task('goal', 'completed');
  const child = task('member', 'interrupted', { parentTaskId: parent.id });
  assert.equal(assignmentOutcome(child, new Map()).settled, false);
  assert.deepEqual(
    alerts([parent, child]).map((e) => e.alert.kind),
    ['interrupted'],
  );
  assert.deepEqual(
    alerts([parent, { ...child, status: 'completed' }]).map(
      (e) => e.alert.taskId,
    ),
    ['goal'],
  );
});
test('exclude history on startup, replays, reconnects and heartbeat-only updates', () => {
  const failed = task('a', 'failed');
  const entries = alerts([failed]);
  assert.deepEqual(newAlerts(undefined, entries), []);
  const seen = rememberAlerts(rememberAlerts(undefined, entries), []);
  const updated = alerts([
    { ...failed, heartbeatAt: 'later' },
    task('b', 'completed'),
  ]);
  assert.deepEqual(
    newAlerts(seen, updated).map((e) => e.alert.taskId),
    ['b'],
  );
  assert.deepEqual(newAlerts(rememberAlerts(seen, updated), updated), []);
  assert.equal(
    rememberAlerts(
      new Set(Array.from({ length: 2500 }, (_, i) => String(i))),
      entries,
    ).size,
    2048,
  );
});
test('quiet hours include the start and exclude the end in local time across midnight', () => {
  const prefs = normalizeAlertPreferences({
    quiet: true,
    from: '22:15',
    until: '08:00',
    muted: ['review'],
  });
  const at = (h, m) => new Date(2025, 0, 1, h, m);
  assert.equal(shouldNotify(prefs, 'approval', at(22, 14)), true);
  assert.equal(shouldNotify(prefs, 'approval', at(22, 15)), false);
  assert.equal(shouldNotify(prefs, 'failed', at(1, 0)), false);
  assert.equal(shouldNotify(prefs, 'failed', at(8, 0)), true);
  assert.equal(shouldNotify(prefs, 'review', at(12, 0)), false);
  assert.equal(
    shouldNotify(
      { ...prefs, from: '10:00', until: '15:00' },
      'completed',
      at(12, 0),
    ),
    false,
  );
  assert.equal(
    shouldNotify({ ...prefs, enabled: false }, 'failed', at(14, 0)),
    false,
  );
});
test('reject unexpected IPC payloads and normalize persisted preferences', () => {
  const valid = { roomId: 'a', taskId: 'b', kind: 'completed' };
  for (const bad of [
    null,
    [],
    {},
    'abc',
    { ...valid, body: 'text' },
    { ...valid, kind: 'constructor' },
    { ...valid, taskId: '../abc' },
    { ...valid, kind: 'approval' },
    { ...valid, roomId: 'a'.repeat(200) },
  ])
    assert.equal(isOfficeAlert(bad), false);
  const prefs = normalizeAlertPreferences({
    from: '27:90',
    until: null,
    muted: ['review', 'bogus', 'review'],
    acknowledged: [false, ...Array.from({ length: 400 }, (_, i) => String(i))],
  });
  assert.equal(prefs.from, '22:00');
  assert.equal(prefs.until, '08:00');
  assert.deepEqual(prefs.muted, ['review']);
  assert.equal(prefs.acknowledged.length, 300);
  assert.equal(prefs.acknowledged[0], '100');
});
