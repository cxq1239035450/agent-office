import './fixtures/local-only.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  QualityReview,
} = require('../apps/server/dist/runtime/quality-review.js');
const {
  RuntimeService,
} = require('../apps/server/dist/runtime/runtime.service.js');
const {
  buildTeamBrief,
  DELIVERY_REPORT_FORMAT,
} = require('../apps/server/dist/runtime/team-brief.js');

const root = {
  id: 'lead',
  roomId: 'room',
  agentId: 'manager',
  agentName: '主管',
  routeMode: 'router',
  prompt: '完善搜索',
  mandate: '[蜂巢模式]',
  summary: '已派单',
  status: 'completed',
};
const task = (id, extra = {}) => ({
  id,
  roomId: root.roomId,
  agentId: 'dev',
  agentName: '开发',
  model: 'dev-model',
  routeMode: 'delegated',
  parentTaskId: root.id,
  prompt: '改进搜索体验',
  status: 'completed',
  ...extra,
});
const verdict = (status, extra = {}) => ({
  status,
  round: 1,
  checks: [],
  evidence: [],
  issues: [],
  ...extra,
});
function fixture(records) {
  const all = new Map([root, ...records].map((t) => [t.id, t]));
  const store = {
    getTask: (id) => all.get(id),
    listChildTasks: (_roomId, id) =>
      records.filter((t) => t.parentTaskId === id),
    getTasksByIds: (ids) => ids.map((id) => all.get(id)).filter(Boolean),
  };
  const runtime = Object.assign(Object.create(RuntimeService.prototype), {
    stateStore: store,
    quality: new QualityReview(store),
  });
  return (id = root.id, roomId = root.roomId) =>
    runtime.getDeliverySummary(roomId, id);
}

test('delivery keeps one original assignment, the validated latest version, and distinct sources of evidence', () => {
  const original = task('original', {
    review: verdict('superseded', { reworkTaskId: 'fixed' }),
    summary: 'outdated answer',
    dependsOn: ['context'],
  });
  const fixed = task('fixed', {
    parentTaskId: 'original',
    reworkOf: 'original',
    prompt: 'internal-repair',
    report:
      '[交付报告]\n结论：已恢复搜索\n改动：搜索结果\n验证：手动查找\n遗留问题：待核对低带宽',
    changedFiles: [{ status: 'M', path: 'src/Search.tsx' }],
    logPath: 'private-log',
    worktreePath: 'private-directory',
    sessionId: 'private-session',
    review: verdict('passed', {
      reviewerId: 'qa',
      reviewerName: '测试',
      reviewTaskId: 'checker',
      fingerprint: 'private-fingerprint',
      evidence: ['真实复查依据'],
      checks: [{ name: 'lint', status: 'passed', evidence: '0 warnings' }],
    }),
  });
  const checker = task('checker', {
    reviewOf: 'fixed',
    agentId: 'qa',
    model: 'independent-model',
    prompt: 'internal-review',
  });
  const callback = {
    ...root,
    id: 'callback',
    parentTaskId: root.id,
    prompt: '[团队任务全部回执汇总 (1/1)] internal-reply',
    summary: '已确认完整交付',
  };
  const get = fixture([
    original,
    fixed,
    checker,
    callback,
    task('context', { agentName: '设计', parentTaskId: 'other' }),
  ]);
  const result = get();
  assert.deepEqual(
    [result.hive, result.delegated, result.total, result.settled],
    [true, true, 1, 1],
  );
  assert.equal(result.summary, callback.summary);
  const [row] = result.assignments;
  assert.deepEqual(
    [row.id, row.effectiveTaskId, row.goal],
    ['original', 'fixed', original.prompt],
  );
  assert.deepEqual(row.dependencies, ['设计']);
  assert.deepEqual(row.reported, {
    conclusion: '已恢复搜索',
    changes: '搜索结果',
    verification: '手动查找',
    risks: '待核对低带宽',
  });
  assert.equal(row.review.status, 'passed');
  assert.deepEqual(row.review.evidence, ['真实复查依据']);
  assert.equal(row.checks[0].evidence, '0 warnings');
  assert.deepEqual(row.files, fixed.changedFiles);
  assert.doesNotMatch(JSON.stringify(result), /outdated|internal-|private-/);
  assert.deepEqual(get('callback'), result);
  assert.deepEqual(get('fixed').assignments, [row]);
  assert.equal(get('checker').goal, original.prompt);
});

test('delivery rejects cross-room roots and excludes unrelated attempts, dependencies and callbacks', () => {
  const failed = task('failed', {
    status: 'failed',
    error: '验证失败',
    dependsOn: ['other-room'],
  });
  const active = task('active', { status: 'running', summary: '等待执行' });
  const get = fixture([
    failed,
    active,
    task('other-room', { roomId: 'stranger', agentName: 'confidential' }),
    task('unexpected', {
      routeMode: 'router',
      prompt: '[团队任务全部回执汇总 (2/2)]',
      summary: 'confidential',
    }),
    task('rework', { reworkOf: failed.id, prompt: 'internal-repair' }),
    task('waiting', { review: verdict('reviewing') }),
  ]);
  assert.throws(
    () => get(root.id, 'stranger'),
    (err) => err.status === 404,
  );
  assert.throws(
    () => get('absent'),
    (err) => err.status === 404,
  );
  const data = get();
  assert.equal(data.total, 3);
  assert.equal(data.settled, 1);
  assert.equal(data.assignments[0].error, '验证失败');
  assert.deepEqual(data.assignments[1].reported, {});
  assert.doesNotMatch(JSON.stringify(data), /confidential|internal-repair/);
});

test('missing, cyclic, wrong-author or foreign repairs cannot turn a superseded assignment green', () => {
  const source = task('source', {
    review: verdict('superseded', { reworkTaskId: 'repair' }),
  });
  for (const mutation of [
    null,
    { roomId: 'stranger' },
    { agentId: 'other' },
    { reworkOf: 'unrelated' },
  ]) {
    const get = fixture([
      source,
      ...(mutation
        ? [
            task('repair', {
              parentTaskId: 'source',
              reworkOf: 'source',
              ...mutation,
            }),
          ]
        : []),
    ]);
    const result = get();
    assert.equal(result.settled, 0);
    assert.equal(result.assignments[0].effectiveTaskId, 'source');
  }
  const cycle = task('repair', {
    parentTaskId: 'source',
    reworkOf: 'source',
    review: verdict('superseded', { reworkTaskId: 'source' }),
  });
  assert.equal(fixture([source, cycle])().settled, 0);
});

test('a worker claim, incomplete review, failed check or same model cannot constitute a pass', () => {
  const review = verdict('passed', {
    fingerprint: 'f',
    reviewerId: 'qa',
    reviewTaskId: 'review',
    evidence: ['检查说明'],
  });
  const checker = task('review', {
    agentId: 'qa',
    reviewOf: 'source',
    model: 'different',
  });
  for (const [r, check] of [
    [review, undefined],
    [{ ...review, evidence: [] }, checker],
    [review, { ...checker, model: 'dev-model' }],
    [
      {
        ...review,
        checks: [
          {
            status: 'failed',
            inconclusive: true,
            name: 'build',
            evidence: 'timeout',
          },
        ],
      },
      checker,
    ],
  ]) {
    const source = task('source', { summary: '自述全部通过', review: r });
    const row = fixture([source, ...(check ? [check] : [])])().assignments[0];
    assert.equal(row.review.status, 'blocked');
    assert.match(row.review.issues[0], /独立证据/);
    assert.equal(row.reported.conclusion, source.summary);
  }
});

test('delivery is bounded but preserves true aggregate counts and direct task identity', () => {
  const children = Array.from({ length: 69 }, (_, i) =>
    task(String(i), {
      prompt: 'p'.repeat(5000),
      summary: 's'.repeat(5000),
      changedFiles: Array.from({ length: 40 }, (_, j) => ({
        path: String(j),
        status: 'M',
      })),
      status: i === 68 ? 'running' : 'completed',
    }),
  );
  const data = fixture(children)();
  assert.deepEqual(
    [data.total, data.settled, data.assignments.length],
    [69, 68, 64],
  );
  const row = data.assignments[0];
  assert.deepEqual(
    [
      row.files.length,
      row.fileCount,
      row.goal.length,
      row.reported.conclusion.length,
    ],
    [20, 40, 360, 600],
  );
  const direct = fixture([
    task('solo', { routeMode: 'pass_through', parentTaskId: undefined }),
  ])('solo');
  assert.equal(direct.delegated, false);
  assert.equal(direct.total, 1);
  assert.equal(direct.assignments[0].id, 'solo');
});

test('a full team brief gives every dependency space for conclusions, unresolved risks and verification', () => {
  const paths = Array.from(
    { length: 40 },
    (_, i) => 'src/' + i + '/' + 'x'.repeat(235) + '.ts',
  );
  const upstream = Array.from({ length: 20 }, (_, i) =>
    task('up-' + i, {
      report:
        '[交付报告]\n结论：result-' +
        i +
        '  ' +
        'a'.repeat(1700) +
        '\n改动：' +
        'b'.repeat(450) +
        '\n验证：check-' +
        i +
        '\n遗留问题：risk-' +
        i +
        ' pending',
      changedFiles: paths.map((path) => ({ path, status: 'M' })),
      worktreePath: 'not-merged',
    }),
  );
  const brief = buildTeamBrief({
    goal: 'g'.repeat(2000),
    currentTask: task('current', {
      handoff: {
        expectedFiles: paths,
        verifyCommand: 'pnpm test',
        handoffNotes: 'n'.repeat(2800),
      },
    }),
    siblings: upstream.map((t) => ({
      ...t,
      handoff: { expectedFiles: paths },
    })),
    upstream,
  });
  assert.ok(brief.length <= 12000 + 2 + DELIVERY_REPORT_FORMAT.length);
  assert.ok(brief.endsWith(DELIVERY_REPORT_FORMAT));
  assert.match(brief, /pnpm test/);
  assert.match(brief, /文件边界重叠提醒/);
  assert.equal(brief.match(/尚未合并/g).length, 20);
  for (let i = 0; i < upstream.length; i++) {
    for (const word of ['result-', 'check-', 'risk-'])
      assert.ok(brief.includes(word + i), word + i);
    assert.ok(brief.includes('任务 up-' + i + '）'));
  }
});
