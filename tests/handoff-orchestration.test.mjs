import './fixtures/local-only.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  RuntimeService,
} = require('../apps/server/dist/runtime/runtime.service.js');
const {
  StateStoreService,
} = require('../apps/server/dist/store/state-store.service.js');
const {
  WatchdogService,
} = require('../apps/server/dist/runtime/watchdog.service.js');
const {
  WorktreeService,
} = require('../apps/server/dist/runtime/worktree.service.js');
const {
  buildLeadWakeupPrompt,
  FanInBarrierCoordinator,
  MAX_PROMPT_LENGTH,
} = require('../apps/server/dist/runtime/fan-in-barrier.js');
const {
  buildStoredReport,
  buildTeamBrief,
  cleanMarkdownFieldValue,
  extractFinalMessage,
  findFileOwnershipOverlaps,
  formatChangedFilesBrief,
  hasActionableRisk,
  isBlockedDeliveryConclusion,
  isBlockedUpstreamDelivery,
  normalizeHandoffMetadata,
  parseDeliveryReport,
  stripHandoffNoise,
} = require('../apps/server/dist/runtime/team-brief.js');

const mcpRoot = new URL('../packages/orchestrator-mcp/', import.meta.url);
const mcpEntry = fileURLToPath(new URL('dist/index.js', mcpRoot));
const sdkRoot = new URL(
  'node_modules/@modelcontextprotocol/sdk/dist/esm/',
  mcpRoot,
);

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (predicate, message, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await delay(15);
  }
};

test('stripHandoffNoise, extractFinalMessage, and parseDeliveryReport strip reflection/tool noise cleanly', () => {
  const ansi = `${String.fromCharCode(0x1b)}[32mPASS${String.fromCharCode(0x1b)}[0m`;
  const noisy = [
    JSON.stringify({
      type: 'tool_call',
      toolName: 'Read',
      result: 'should never win as final message',
    }),
    JSON.stringify({
      type: 'tool_result',
      content: 'raw tool output',
    }),
    JSON.stringify({
      type: 'completion',
      finalText: [
        `执行完毕 ${ansi}`,
        '[交付报告]',
        '结论：完成，已实现登录限流中间件',
        '改动：src/auth/rate-limit.ts 与 src/auth/routes.ts',
        '验证：pnpm test 通过 (12/12)',
        '遗留问题：生产 Redis TTL 阈值需主管确认',
        '<!-- MEMORY_NOTE: internal reflection note -->',
        '<!-- PLAYBOOK_RULE: hidden rule -->',
      ].join('\n'),
    }),
    JSON.stringify({ type: 'message', text: 'late generic frame' }),
  ].join('\n');

  const finalMsg = extractFinalMessage(noisy);
  assert.match(finalMsg, /执行完毕 PASS/);
  assert.doesNotMatch(finalMsg, /MEMORY_NOTE|PLAYBOOK_RULE|raw tool output/);
  assert.doesNotMatch(finalMsg, /late generic frame/);

  const parsed = parseDeliveryReport(
    buildStoredReport(finalMsg, '变更文件 (2): M src/auth/routes.ts, A src/auth/rate-limit.ts'),
  );
  assert.ok(parsed);
  assert.equal(parsed.conclusion, '完成，已实现登录限流中间件');
  assert.equal(parsed.changes, 'src/auth/rate-limit.ts 与 src/auth/routes.ts');
  assert.equal(parsed.verification, 'pnpm test 通过 (12/12)');
  assert.equal(parsed.risks, '生产 Redis TTL 阈值需主管确认');
  assert.equal(hasActionableRisk(parsed.risks), true);
  assert.equal(hasActionableRisk('无'), false);
  assert.equal(hasActionableRisk('None.'), false);
  assert.equal(
    stripHandoffNoise('hello <!-- SHARED_MEMORY: secret --> world'),
    'hello  world',
  );
});

test('large hive reports fit one wake-up and preserve every final id and the merge boundary', () => {
  const entries = Array.from({ length: 32 }, (_, i) => {
    const original = {
      id: 'original-' + i, roomId: 'r', agentId: 'worker-' + i,
      agentName: '专员 ' + i, status: 'completed', prompt: '验证',
      report: '已执行全量验证。'.repeat(900),
    };
    const latest = {
      ...original, id: 'result-' + i + '-final', reworkOf: original.id,
      ...(i === 31 ? { status: 'failed', error: '最后一项失败' } : {}),
    };
    return { original, latest };
  });
  const prompt = buildLeadWakeupPrompt({ entries });
  assert.ok(prompt.length <= MAX_PROMPT_LENGTH);
  assert.match(prompt, /回执较长/);
  for (const { original, latest } of entries) {
    assert.ok(prompt.includes(latest.id));
    assert.ok(prompt.includes('原任务 ' + original.id));
  }
  assert.match(prompt, /最后一项失败/);
  assert.match(prompt, /不要自行合并/);
});

test('the lead rollup is single-flight and a rejected dispatch never acknowledges the batch', async () => {
  const room = { id: 'r' };
  const lead = { id: 'lead', provider: 'codex' };
  const parent = { id: 'root', prompt: '目标', sessionId: 'current' };
  const children = [{ id: 'a', status: 'completed', agentName: '甲', prompt: '检查' }];
  const events = [];
  let attempts = 0;
  const barrier = new FanInBarrierCoordinator(
    { broadcast: (event) => events.push(event) }, {},
    async (_room, _agent, req) => {
      assert.equal(req.parentTaskId, 'root');
      if (++attempts === 1) throw new Error('stopped');
    },
  );
  const wake = () => barrier.wakeLeadWithConsolidatedResults(room, lead, children, parent);
  wake();
  wake();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1);
  assert.equal(barrier.isDelivered('a'), false);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'error');
  assert.match(events[0].bubbleText, /汇总启动失败/);
  wake();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(barrier.isDelivered('a'), true);
  wake();
  assert.equal(attempts, 2);
  assert.equal(events.length, 1, 'no fake active event on the old parent');
});

test('normalizeHandoffMetadata and buildTeamBrief surface ownership boundaries, overlap warnings, diff stats, and upstream risks', () => {
  const handoff = normalizeHandoffMetadata({
    expectedFiles: [
      './apps/server/src/auth/login.ts',
      'apps\\server\\src\\auth\\login.ts',
      'apps/server/src/shared/',
    ],
    verifyCommand: '  pnpm --filter @agent-office/server test  ',
    handoffNotes: '沿用现有 JWT secret<!-- MEMORY_NOTE: drop me -->',
  });
  assert.deepEqual(handoff, {
    expectedFiles: ['apps/server/src/auth/login.ts', 'apps/server/src/shared/'],
    verifyCommand: 'pnpm --filter @agent-office/server test',
    handoffNotes: '沿用现有 JWT secret',
  });

  const base = {
    roomId: 'r1',
    provider: 'codex',
    routeMode: 'delegated',
    heartbeatAt: '',
    createdAt: '',
  };
  const sibling = {
    ...base,
    id: 'sib-1',
    agentId: 'worker-b',
    agentName: '后端专员',
    prompt: '重构共享工具模块',
    status: 'running',
    worktreeBranch: 'agent-office/worker-b/sib1',
    handoff: { expectedFiles: ['apps/server/src/shared/token.ts'] },
  };
  const upstream = {
    ...base,
    id: 'up-1',
    agentId: 'worker-a',
    agentName: '架构师',
    prompt: '定义鉴权接口',
    status: 'completed',
    worktreePath: '/tmp/wt-up1',
    worktreeBranch: 'agent-office/worker-a/up1',
    changedFiles: [
      { status: 'A', path: 'packages/shared/src/auth.ts' },
      { status: 'M', path: 'packages/shared/src/index.ts' },
    ],
    review: {
      status: 'passed',
      round: 1,
      issues: [],
      evidence: ['Verified auth.ts exports'],
      checks: [{ name: 'typecheck', status: 'passed', evidence: 'ok' }],
      updatedAt: '',
    },
    report: [
      '[交付报告]',
      '结论：完成，已导出 AuthPayload 类型',
      '改动：packages/shared/src/auth.ts',
      '验证：pnpm --filter @agent-office/shared build 通过',
      '遗留问题：刷新令牌过期时间待前端对齐',
      '<!-- MEMORY_NOTE: should be stripped -->',
    ].join('\n'),
    logPath: '/tmp/runs/up-1.log',
  };

  const overlaps = findFileOwnershipOverlaps(handoff.expectedFiles, [sibling]);
  assert.equal(overlaps.length, 1);
  assert.equal(overlaps[0].siblingName, '后端专员');

  const brief = buildTeamBrief({
    goal: '上线完整登录鉴权',
    currentTask: {
      id: 'cur-1',
      agentId: 'worker-c',
      agentName: '登录专员',
      handoff,
    },
    siblings: [sibling],
    upstream: [upstream],
    upstreamDiffStats: {
      'up-1': ' packages/shared/src/auth.ts | 35 +++++++++++++++++++\n 1 file changed',
    },
  });

  assert.match(brief, /\[本次交接约束\]/);
  assert.match(brief, /apps\/server\/src\/auth\/login\.ts/);
  assert.match(brief, /pnpm --filter @agent-office\/server test/);
  assert.match(brief, /沿用现有 JWT secret/);
  assert.match(brief, /同批文件归属边界/);
  assert.match(brief, /⚠ 文件边界重叠提醒/);
  assert.match(brief, /分支：agent-office\/worker-a\/up1/);
  assert.match(brief, /变更文件 \(2\): A packages\/shared\/src\/auth\.ts/);
  assert.match(brief, /变更统计：/);
  assert.match(brief, /自动验证：1\/1 通过/);
  assert.match(brief, /⚠ 上游遗留风险\/待决策：刷新令牌过期时间待前端对齐/);
  assert.match(brief, /recall_task_log\(taskId="up-1"\)/);
  assert.doesNotMatch(brief, /MEMORY_NOTE/);
});

test('buildLeadWakeupPrompt produces executive rollup, rework mapping, partial-failure guidance, and merge checklist', () => {
  const base = {
    roomId: 'r1',
    provider: 'codex',
    routeMode: 'delegated',
    prompt: 'task',
    heartbeatAt: '',
    createdAt: '',
  };
  const passedOrig = {
    ...base,
    id: 't-orig',
    agentId: 'fe',
    agentName: '前端专员',
    status: 'completed',
  };
  const passedLatest = {
    ...base,
    id: 't-rework',
    reworkOf: 't-orig',
    agentId: 'fe',
    agentName: '前端专员',
    status: 'completed',
    worktreePath: '/tmp/wt-fe',
    worktreeBranch: 'agent-office/fe/rework',
    changedFiles: [{ status: 'M', path: 'apps/web/src/Login.tsx' }],
    review: {
      status: 'passed',
      round: 2,
      reviewerName: '独立复查',
      reviewerModel: 'gpt-6.2-sol',
      issues: [],
      evidence: ['checked Login.tsx'],
      checks: [{ name: 'build', status: 'passed', evidence: 'ok' }],
      updatedAt: '',
    },
    report:
      '[交付报告]\n结论：完成登录页修复\n改动：Login.tsx\n验证：build 通过\n遗留问题：移动端字号待确认',
    logPath: '/tmp/runs/t-rework.log',
  };
  const failedTask = {
    ...base,
    id: 't-fail',
    agentId: 'be',
    agentName: '后端专员',
    status: 'failed',
    error: 'Migration conflict on users table',
    logPath: '/tmp/runs/t-fail.log',
  };
  const blockedTask = {
    ...base,
    id: 't-block',
    agentId: 'qa',
    agentName: '测试专员',
    status: 'completed',
    worktreePath: '/tmp/wt-qa',
    worktreeBranch: 'agent-office/qa/block',
    review: {
      status: 'blocked',
      round: 1,
      decisionBy: 'lead',
      issues: ['需求对错误码 401/403 定义不明确'],
      evidence: ['auth.ts'],
      checks: [],
      updatedAt: '',
    },
    summary: '完成排查但存在歧义',
  };

  const prompt = buildLeadWakeupPrompt({
    entries: [
      { original: passedOrig, latest: passedLatest },
      { original: failedTask, latest: failedTask },
      { original: blockedTask, latest: blockedTask },
    ],
    parentTask: {
      ...base,
      id: 'lead-1',
      agentId: 'lead',
      agentName: '主管',
      routeMode: 'router',
      prompt: '完成登录全链路改造',
      status: 'completed',
    },
  });

  assert.match(prompt, /团队任务全部回执汇总 \(3\/3\)/);
  assert.match(prompt, /\[执行与验收总览\]/);
  assert.match(prompt, /完成 2，失败\/中断 1/);
  assert.match(prompt, /通过 1，需修改 0，受阻\/失效 1/);
  assert.match(prompt, /请勿重复派发已完成项/);
  assert.match(prompt, /原派单 t-orig 的第 2 轮返工版本/);
  assert.match(prompt, /变更文件 \(1\): M apps\/web\/src\/Login\.tsx/);
  assert.match(prompt, /⚠ 遗留风险\/待决策: 移动端字号待确认/);
  assert.match(prompt, /Migration conflict on users table/);
  assert.match(prompt, /recall_task_log\(taskId="t-fail", grep="error"\)/);
  assert.match(prompt, /需要主管判断，自动处理已停止/);
  assert.match(prompt, /\[待合并与后续检查清单\]/);
  assert.match(prompt, /\[可合并，待用户确认\] 前端专员 \(t-rework\)/);
  assert.match(prompt, /\[执行未完成\] 后端专员 \(t-fail\)/);
  assert.match(prompt, /\[验收未通过\] 测试专员 \(t-block\)/);
  assert.equal(
    formatChangedFilesBrief(
      Array.from({ length: 14 }, (_, i) => ({ status: 'M', path: `f${i}.ts` })),
      12,
    ).includes('+2 项'),
    true,
  );
});

test('end-to-end Git handoff: structured fields persist, review sees handoff, downstream gets diff stat & lineage', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-handoff-e2e-'));
  const repoDir = join(root, 'repo');
  execFileSync('git', ['init', '-q', repoDir]);
  writeFileSync(join(repoDir, 'base.ts'), 'export const base = 1;\n', 'utf8');
  execFileSync('git', ['add', 'base.ts'], { cwd: repoDir });
  execFileSync(
    'git',
    [
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=Test',
      'commit',
      '-qm',
      'init',
    ],
    { cwd: repoDir },
  );

  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {}, invalidate() {} };
  const watchdog = new WatchdogService(store, gateway);
  const worktree = new WorktreeService({ syncRoomToDir: async () => {} });
  const memory = {
    buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async (_r, _a, _id, output) => ({
      cleanedOutput: (output ?? '').replace(
        /<!--\s*MEMORY_NOTE:[\s\S]*?-->/gi,
        '',
      ),
      notesAdded: 0,
    }),
  };
  const runtime = new RuntimeService(gateway, store, worktree, watchdog, memory);

  const lead = {
    id: 'lead',
    name: '主管',
    title: 'Lead',
    provider: 'codex',
    roleType: 'lead',
  };
  const devA = {
    id: 'dev-a',
    name: '接口专员',
    title: 'Backend',
    provider: 'codex',
    roleType: 'worker',
    model: 'gpt-6.2-astra',
  };
  const devB = {
    id: 'dev-b',
    name: '前端专员',
    title: 'Frontend',
    provider: 'codex',
    roleType: 'worker',
    model: 'gpt-6.2-astra',
  };
  const reviewer = {
    id: 'qa',
    name: '独立复查',
    title: '质量复查员',
    provider: 'codex',
    roleType: 'worker',
    model: 'gpt-6.2-sol',
  };
  const room = {
    id: 'handoff-room',
    folderPath: repoDir,
    leadAgentId: 'lead',
    agents: [lead, devA, devB, reviewer],
    updatedAt: new Date().toISOString(),
  };

  const calls = [];
  runtime.setAdapter('codex', {
    async runTask(req) {
      calls.push(req);
      if (req.readOnlyReview) {
        return {
          success: true,
          output:
            '<office-review>{"verdict":"passed","issues":[],"evidence":["Verified api.ts changes"]}</office-review>',
        };
      }
      if (req.agent.id === 'dev-a') {
        writeFileSync(
          join(req.workingDir, 'api.ts'),
          'export interface Session { token: string }\n',
          'utf8',
        );
        return {
          success: true,
          output: [
            '[交付报告]',
            '结论：完成，已新增 api.ts 契约',
            '改动：api.ts',
            '验证：tsc --noEmit 通过',
            '遗留问题：前端需补充错误态提示',
            '<!-- MEMORY_NOTE: private note -->',
          ].join('\n'),
        };
      }
      return {
        success: true,
        output: [
          '[交付报告]',
          '结论：完成，已接入 api.ts',
          '改动：无',
          '验证：静态检查通过',
          '遗留问题：无',
        ].join('\n'),
      };
    },
    async stopTask() {},
  });

  t.after(async () => {
    await runtime.onModuleDestroy();
    store.onModuleDestroy();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const now = new Date().toISOString();
  store.createTask({
    id: 'lead-root',
    roomId: room.id,
    agentId: lead.id,
    agentName: lead.name,
    provider: 'codex',
    routeMode: 'router',
    prompt: '重构会话鉴权链路',
    status: 'running',
    heartbeatAt: now,
    createdAt: now,
  });

  const up = await runtime.dispatchTask(room, devA, {
    prompt: '新增会话接口契约',
    routeMode: 'delegated',
    parentTaskId: 'lead-root',
    expectedFiles: ['api.ts'],
    verifyCommand: 'tsc --noEmit',
    handoffNotes: '导出 Session 接口供下游使用',
    async: true,
  });
  const down = await runtime.dispatchTask(room, devB, {
    prompt: '基于上游契约接入前端',
    routeMode: 'delegated',
    parentTaskId: 'lead-root',
    dependsOn: [up.task.id],
    expectedFiles: ['ui.tsx'],
    verifyCommand: 'pnpm web typecheck',
    async: true,
  });

  const waited = await runtime.waitForTasks(room, {
    taskIds: [up.task.id, down.task.id],
    waiterTaskId: 'lead-root',
    timeoutMs: 15_000,
  });
  assert.equal(waited.allCompleted, true);

  const upReceipt = waited.tasks.find((item) => item.id === up.task.id);
  assert.equal(upReceipt.status, 'completed');
  assert.equal(upReceipt.review?.status, 'passed');
  assert.equal(upReceipt.conclusion, '完成，已新增 api.ts 契约');
  assert.deepEqual(upReceipt.changedFiles, [{ status: 'A', path: 'api.ts' }]);
  assert.deepEqual(upReceipt.handoff, {
    expectedFiles: ['api.ts'],
    verifyCommand: 'tsc --noEmit',
    handoffNotes: '导出 Session 接口供下游使用',
  });

  // Reviewer received handoff metadata in read-only mode without weakening isolation.
  const reviewCall = calls.find((c) => c.readOnlyReview);
  assert.ok(reviewCall);
  assert.match(reviewCall.prompt, /预期负责文件.*api\.ts/);
  assert.match(reviewCall.prompt, /约定验证命令.*tsc --noEmit/);
  assert.match(reviewCall.prompt, /交接说明.*导出 Session 接口/);

  // Downstream received upstream branch, changed files, diff stat, review evidence, risks, and clean report.
  const downCall = calls.find((c) => c.agent.id === 'dev-b');
  assert.ok(downCall);
  assert.match(downCall.teamBrief, /\[本次交接约束\]/);
  assert.match(downCall.teamBrief, /ui\.tsx/);
  assert.match(downCall.teamBrief, /分支：agent-office\/dev-a\//);
  assert.match(downCall.teamBrief, /变更文件 \(1\): A api\.ts/);
  assert.match(downCall.teamBrief, /变更统计：/);
  assert.match(downCall.teamBrief, /复查依据：Verified api\.ts changes/);
  assert.match(downCall.teamBrief, /⚠ 上游遗留风险\/待决策：前端需补充错误态提示/);
  assert.doesNotMatch(downCall.teamBrief, /MEMORY_NOTE/);

  // TaskDetailResponse exposes parsed deliveryReport and complete clickable lineage from SQLite.
  const upDetail = await runtime.getTaskDetail(room.id, up.task.id);
  assert.equal(upDetail.deliveryReport?.conclusion, '完成，已新增 api.ts 契约');
  assert.equal(upDetail.deliveryReport?.risks, '前端需补充错误态提示');
  assert.equal(upDetail.lineage?.parent?.id, 'lead-root');
  assert.equal(upDetail.lineage?.reviews.length, 1);

  const downDetail = await runtime.getTaskDetail(room.id, down.task.id);
  assert.equal(downDetail.lineage?.parent?.id, 'lead-root');
  assert.deepEqual(
    downDetail.lineage?.upstream.map((n) => n.id),
    [up.task.id],
  );
  assert.equal(downDetail.lineage?.upstream[0].changedFilesCount, 1);

  const leadDetail = await runtime.getTaskDetail(room.id, 'lead-root');
  assert.deepEqual(
    leadDetail.lineage?.children.map((n) => n.id).sort(),
    [up.task.id, down.task.id].sort(),
  );
});

test('fast-worker Fan-In race: Lead still wakes once when all delegated workers finish before Lead exits', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-fast-fanin-'));
  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {}, invalidate() {} };
  const watchdog = new WatchdogService(store, gateway);
  const worktree = new WorktreeService({ syncRoomToDir: async () => {} });
  const memory = {
    buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async (_r, _a, _id, output) => ({
      cleanedOutput: output ?? '',
      notesAdded: 0,
    }),
  };
  const runtime = new RuntimeService(gateway, store, worktree, watchdog, memory);
  const lead = { id: 'lead', name: '主管', provider: 'codex', roleType: 'lead' };
  const alpha = { id: 'alpha', name: '专员A', provider: 'codex', roleType: 'worker' };
  const room = {
    id: 'fast-room',
    folderPath: root,
    leadAgentId: 'lead',
    agents: [lead, alpha],
    updatedAt: new Date().toISOString(),
  };

  const leadPrompts = [];
  let workerDone;
  const workerFinished = new Promise((r) => {
    workerDone = r;
  });

  runtime.setAdapter('codex', {
    async runTask(req) {
      if (req.agent.id === 'lead') {
        leadPrompts.push(req.prompt);
        if (req.prompt === 'START_FAST_WORKERS') {
          await runtime.dispatchTask(room, alpha, {
            prompt: 'instant job',
            routeMode: 'delegated',
            parentTaskId: req.taskId,
            isolateWorktree: false,
            async: true,
          });
          // Wait until the worker has ALREADY finished BEFORE Lead exits without calling waitForTasks!
          await workerFinished;
          await delay(30);
          return {
            success: true,
            output: '已派单并退出',
            sessionId: 'lead-fast-sess',
          };
        }
        return { success: true, output: '收到汇报并汇总完毕' };
      }
      workerDone();
      return {
        success: true,
        output: '[交付报告]\n结论：完成，极速交付\n改动：无\n验证：已检查\n遗留问题：无',
      };
    },
    async stopTask() {},
  });

  t.after(async () => {
    await runtime.onModuleDestroy();
    store.onModuleDestroy();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  await runtime.dispatchTask(room, lead, {
    prompt: 'START_FAST_WORKERS',
    routeMode: 'router',
    isolateWorktree: false,
    async: false,
  });

  await waitFor(
    () => leadPrompts.length >= 2,
    'Lead must be woken with fast worker results instead of dropping them',
  );
  await delay(60);
  assert.equal(leadPrompts.length, 2, 'Lead should wake exactly once');
  assert.match(leadPrompts[1], /团队任务全部回执汇总 \(1\/1\)/);
  assert.match(leadPrompts[1], /极速交付/);
});

test('dependent task fails fast when one upstream fails while another upstream is still running', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-failfast-'));
  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {}, invalidate() {} };
  const watchdog = new WatchdogService(store, gateway);
  const worktree = new WorktreeService({ syncRoomToDir: async () => {} });
  const memory = {
    buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async (_r, _a, _id, output) => ({
      cleanedOutput: output ?? '',
      notesAdded: 0,
    }),
  };
  const runtime = new RuntimeService(gateway, store, worktree, watchdog, memory);
  const a = { id: 'a', name: 'A', provider: 'codex', roleType: 'worker' };
  const b = { id: 'b', name: 'B', provider: 'codex', roleType: 'worker' };
  const c = { id: 'c', name: 'C', provider: 'codex', roleType: 'worker' };
  const room = {
    id: 'ff-room',
    folderPath: root,
    leadAgentId: 'lead',
    agents: [
      { id: 'lead', name: 'lead', provider: 'codex', roleType: 'lead' },
      a,
      b,
      c,
    ],
    updatedAt: new Date().toISOString(),
  };

  let releaseSlowB;
  const slowBGate = new Promise((r) => {
    releaseSlowB = r;
  });
  let cStarted = false;
  runtime.setAdapter('codex', {
    async runTask(req) {
      if (req.agent.id === 'a') {
        await delay(20);
        return { success: false, output: '', error: 'A crashed' };
      }
      if (req.agent.id === 'b') {
        await slowBGate;
        return { success: true, output: 'B done' };
      }
      cStarted = true;
      return { success: true, output: 'C done' };
    },
    async stopTask() {
      releaseSlowB?.();
    },
  });

  t.after(async () => {
    releaseSlowB?.();
    await runtime.onModuleDestroy();
    store.onModuleDestroy();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const taskA = await runtime.dispatchTask(room, a, {
    prompt: 'run A',
    routeMode: 'delegated',
    isolateWorktree: false,
    async: true,
  });
  const taskB = await runtime.dispatchTask(room, b, {
    prompt: 'run B',
    routeMode: 'delegated',
    isolateWorktree: false,
    async: true,
  });
  const taskC = await runtime.dispatchTask(room, c, {
    prompt: 'run C',
    routeMode: 'delegated',
    dependsOn: [taskA.task.id, taskB.task.id],
    isolateWorktree: false,
    async: true,
  });

  // C must fail immediately once A fails, even though B is still running!
  await waitFor(
    () => store.getTask(taskC.task.id)?.status === 'failed',
    'downstream task should fail fast when A fails',
  );
  assert.equal(store.getTask(taskB.task.id)?.status, 'running');
  assert.equal(cStarted, false);
  assert.match(store.getTask(taskC.task.id)?.error ?? '', /上游任务「A」未通过/);

  // Self-dependency validation rejects cleanly
  await assert.rejects(
    runtime.dispatchTask(
      room,
      c,
      {
        prompt: 'self dep',
        routeMode: 'delegated',
        dependsOn: ['self-id'],
        isolateWorktree: false,
      },
      'self-id',
    ),
    /不能依赖自身/,
  );

  releaseSlowB();
  await waitFor(
    () => store.getTask(taskB.task.id)?.status === 'completed',
    'B finishes cleanly',
  );
});

test('orchestrator MCP forwards structured handoff fields and enriches status/wait receipts concisely', async (t) => {
  const { Client } = await import(new URL('client/index.js', sdkRoot).href);
  const { StdioClientTransport } = await import(
    new URL('client/stdio.js', sdkRoot).href
  );

  const requests = [];
  const sampleTask = {
    id: 'task-42',
    roomId: 'r1',
    agentId: 'dev',
    agentName: '后端专员',
    provider: 'codex',
    routeMode: 'delegated',
    prompt: 'Implement rate limit ' + 'x'.repeat(300),
    status: 'completed',
    worktreeBranch: 'agent-office/dev/task42',
    changedFiles: [
      { status: 'M', path: 'apps/server/src/rate-limit.ts' },
      { status: 'A', path: 'tests/rate-limit.test.mjs' },
    ],
    handoff: {
      expectedFiles: ['apps/server/src/rate-limit.ts'],
      verifyCommand: 'pnpm test',
      handoffNotes: 'Reuse token bucket',
    },
    report:
      '[交付报告]\n结论：完成限流器接入\n改动：rate-limit.ts\n验证：pnpm test 通过\n遗留问题：无',
    summary: 'Done',
    review: {
      status: 'passed',
      round: 1,
      reviewerId: 'qa',
      issues: [],
      evidence: ['ok'],
      checks: [],
      updatedAt: '2026-01-01T00:00:00Z',
    },
    heartbeatAt: '2026-01-01T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z',
  };

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/rooms/r1/agents/dev/dispatch') {
        res.end(JSON.stringify({ task: { ...sampleTask, status: 'running' } }));
      } else if (req.url === '/api/rooms/r1/tasks/task-42') {
        res.end(JSON.stringify(sampleTask));
      } else if (req.url?.startsWith('/api/rooms/r1/tasks?')) {
        res.end(JSON.stringify([sampleTask]));
      } else if (req.url === '/api/rooms/r1/tasks/wait') {
        res.end(
          JSON.stringify({
            allCompleted: true,
            timedOut: false,
            total: 1,
            completedCount: 1,
            pendingCount: 0,
            pendingTaskIds: [],
            tasks: [
              {
                id: 'task-42',
                effectiveTaskId: 'task-42',
                agentId: 'dev',
                agentName: '后端专员',
                status: 'completed',
                worktreeBranch: sampleTask.worktreeBranch,
                changedFiles: sampleTask.changedFiles,
                report: sampleTask.report,
                conclusion: '完成限流器接入',
                review: sampleTask.review,
              },
            ],
          }),
        );
      } else {
        res.end(JSON.stringify({ agents: [] }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('AGENT_OFFICE_')) delete env[key];
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry],
    env: {
      ...env,
      AGENT_OFFICE_SERVER_URL: `http://127.0.0.1:${port}`,
      AGENT_OFFICE_ROOM_ID: 'r1',
      AGENT_OFFICE_AGENT_ID: 'lead',
      AGENT_OFFICE_ROLE: 'lead',
      AGENT_OFFICE_TASK_ID: 'lead-1',
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'handoff-mcp-test', version: '1.0.0' });
  t.after(async () => {
    await client.close().catch(() => {});
    await new Promise((r) => server.close(r));
  });
  await client.connect(transport);

  const delegated = await client.callTool({
    name: 'delegate_task',
    arguments: {
      agentId: 'dev',
      instruction: 'Implement rate limit',
      expectedFiles: ['apps/server/src/rate-limit.ts'],
      verifyCommand: 'pnpm test',
      handoffNotes: 'Reuse token bucket',
    },
  });
  assert.ok(!delegated.isError, delegated.content[0].text);
  const dispatchReq = requests.find((r) => r.url.endsWith('/dispatch'));
  assert.deepEqual(dispatchReq.body.expectedFiles, [
    'apps/server/src/rate-limit.ts',
  ]);
  assert.equal(dispatchReq.body.verifyCommand, 'pnpm test');
  assert.equal(dispatchReq.body.handoffNotes, 'Reuse token bucket');

  const single = JSON.parse(
    (
      await client.callTool({
        name: 'check_task_status',
        arguments: { taskId: 'task-42' },
      })
    ).content[0].text,
  );
  assert.match(single.changedFilesSummary, /2 files: M apps\/server\/src\/rate-limit\.ts/);
  assert.equal(single.deliveryExcerpt, '完成限流器接入');

  const listed = JSON.parse(
    (await client.callTool({ name: 'check_task_status', arguments: {} }))
      .content[0].text,
  );
  assert.equal(listed.length, 1);
  assert.ok(listed[0].prompt.length <= 160, 'list preview must stay compact');
  assert.equal(listed[0].worktreeBranch, 'agent-office/dev/task42');
  assert.match(listed[0].changedFilesSummary, /2 files:/);
  assert.equal(listed[0].deliveryExcerpt, '完成限流器接入');

  const waited = JSON.parse(
    (
      await client.callTool({
        name: 'wait_for_tasks',
        arguments: { taskIds: ['task-42'] },
      })
    ).content[0].text,
  );
  assert.equal(waited.tasks[0].conclusion, '完成限流器接入');
  assert.match(waited.tasks[0].changedFilesSummary, /2 files:/);
});

test('bold Markdown stripping parses conclusions/risks cleanly without false warnings and detects blocked conclusions', () => {
  const report1 = [
    '[交付报告]',
    '- **结论：** 完成',
    '- **改动**：**src/store.js** 与 src/server.js',
    '- **验证：** `node --test` 18/18 通过',
    '- **遗留问题：** 无',
  ].join('\n');
  const parsed1 = parseDeliveryReport(report1);
  assert.equal(parsed1?.conclusion, '完成');
  assert.equal(parsed1?.risks, '无');
  assert.equal(hasActionableRisk(parsed1?.risks), false);
  assert.equal(isBlockedDeliveryConclusion(parsed1?.conclusion), false);

  const report2 = [
    '[交付报告]',
    '**结论：完成**。已实现全部功能',
    '**遗留问题**：**无**',
  ].join('\n');
  const parsed2 = parseDeliveryReport(report2);
  assert.equal(parsed2?.conclusion, '完成。已实现全部功能');
  assert.equal(parsed2?.risks, '无');
  assert.equal(hasActionableRisk(parsed2?.risks), false);

  const report3 = [
    '[交付报告]',
    '**结论：** **受阻** — 沙箱命令无法执行',
    '**遗留问题：无**。',
  ].join('\n');
  const parsed3 = parseDeliveryReport(report3);
  assert.equal(parsed3?.conclusion, '受阻 — 沙箱命令无法执行');
  assert.equal(hasActionableRisk(parsed3?.risks), false);
  assert.equal(isBlockedDeliveryConclusion(parsed3?.conclusion), true);
  assert.equal(
    isBlockedUpstreamDelivery({
      status: 'completed',
      changedFiles: [],
      report: report3,
    }).blocked,
    true,
  );
  // Real file edits are never falsely blocked even if the worker noted a partial blocker.
  assert.equal(
    isBlockedUpstreamDelivery({
      status: 'completed',
      changedFiles: [{ status: 'M', path: 'src/store.js' }],
      report: report3,
    }).blocked,
    false,
  );
  assert.equal(cleanMarkdownFieldValue('2 * 3 = 6'), '2 * 3 = 6');
});

test('chunked wait_for_tasks marks settled children delivered on timeout so Fan-In never fires a duplicate Lead wakeup', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-no-double-fanin-'));
  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {}, invalidate() {} };
  const watchdog = new WatchdogService(store, gateway);
  const worktree = new WorktreeService({ syncRoomToDir: async () => {} });
  const memory = {
    buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async (_r, _a, _id, output) => ({
      cleanedOutput: output ?? '',
      notesAdded: 0,
    }),
  };
  const runtime = new RuntimeService(gateway, store, worktree, watchdog, memory);
  const lead = { id: 'lead', name: '主管', provider: 'codex', roleType: 'lead' };
  const fast = { id: 'fast', name: '快专员', provider: 'codex', roleType: 'worker' };
  const slow = { id: 'slow', name: '慢专员', provider: 'codex', roleType: 'worker' };
  const room = {
    id: 'no-dup-room',
    folderPath: root,
    leadAgentId: 'lead',
    agents: [lead, fast, slow],
    updatedAt: new Date().toISOString(),
  };

  let releaseSlow;
  const slowGate = new Promise((r) => {
    releaseSlow = r;
  });
  const leadPrompts = [];

  runtime.setAdapter('codex', {
    async runTask(req) {
      if (req.agent.id === 'lead') {
        leadPrompts.push(req.prompt);
        const fastTask = await runtime.dispatchTask(room, fast, {
          prompt: 'fast job',
          routeMode: 'delegated',
          parentTaskId: req.taskId,
          isolateWorktree: false,
          async: true,
        });
        const slowTask = await runtime.dispatchTask(room, slow, {
          prompt: 'slow job',
          routeMode: 'delegated',
          parentTaskId: req.taskId,
          isolateWorktree: false,
          async: true,
        });
        // Wait #1 times out after 1000ms: `fast` is already settled, `slow` is still running.
        const chunk1 = await runtime.waitForTasks(room, {
          taskIds: [fastTask.task.id, slowTask.task.id],
          waiterTaskId: req.taskId,
          timeoutMs: 1000,
        });
        assert.equal(chunk1.timedOut, true);
        assert.deepEqual(chunk1.pendingTaskIds, [slowTask.task.id]);

        // Release `slow` and wait ONLY for pendingTaskIds, mirroring real Lead chunked waits.
        releaseSlow();
        const chunk2 = await runtime.waitForTasks(room, {
          taskIds: chunk1.pendingTaskIds,
          waiterTaskId: req.taskId,
          timeoutMs: 10_000,
        });
        assert.equal(chunk2.allCompleted, true);
        assert.equal(chunk2.timedOut, false);
        return {
          success: true,
          output: '已收齐全部 2/2 结果并完成汇总',
          sessionId: 'lead-sess-1',
        };
      }
      if (req.agent.id === 'fast') {
        return { success: true, output: 'fast ok' };
      }
      await slowGate;
      return { success: true, output: 'slow ok' };
    },
    async stopTask() {
      releaseSlow?.();
    },
  });

  t.after(async () => {
    releaseSlow?.();
    await runtime.onModuleDestroy();
    store.onModuleDestroy();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  await runtime.dispatchTask(room, lead, {
    prompt: 'RUN_CHUNKED_WAIT',
    routeMode: 'router',
    isolateWorktree: false,
    async: false,
  });

  // Allow any erroneous microtask Fan-In wakeup to fire if the bug were present.
  await delay(120);
  assert.equal(
    leadPrompts.length,
    1,
    'Lead must NOT receive a duplicate Fan-In wakeup after chunked wait_for_tasks already delivered all children',
  );
});

test('semantic blocked upstream with zero file changes fails downstream dependsOn fast', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-blocked-dag-'));
  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {}, invalidate() {} };
  const watchdog = new WatchdogService(store, gateway);
  const worktree = new WorktreeService({ syncRoomToDir: async () => {} });
  const memory = {
    buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async (_r, _a, _id, output) => ({
      cleanedOutput: output ?? '',
      notesAdded: 0,
    }),
  };
  const runtime = new RuntimeService(gateway, store, worktree, watchdog, memory);
  const be = { id: 'be', name: '周后端', provider: 'codex', roleType: 'worker' };
  const qa = { id: 'qa', name: '陈质检', provider: 'codex', roleType: 'worker' };
  const room = {
    id: 'blocked-dag-room',
    folderPath: root,
    leadAgentId: 'lead',
    agents: [
      { id: 'lead', name: '主管', provider: 'codex', roleType: 'lead' },
      be,
      qa,
    ],
    updatedAt: new Date().toISOString(),
  };

  let qaStarted = false;
  runtime.setAdapter('codex', {
    async runTask(req) {
      if (req.agent.id === 'be') {
        return {
          success: true,
          output: [
            '[交付报告]',
            '**结论：** **受阻** — Windows 沙箱命令无法执行，未修改任何代码',
            '改动：无',
            '验证：未执行',
            '遗留问题：需要修复沙箱配置',
          ].join('\n'),
        };
      }
      qaStarted = true;
      return { success: true, output: 'qa ran' };
    },
    async stopTask() {},
  });

  t.after(async () => {
    await runtime.onModuleDestroy();
    store.onModuleDestroy();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const up = await runtime.dispatchTask(room, be, {
    prompt: 'Implement backend',
    routeMode: 'delegated',
    isolateWorktree: false,
    async: true,
  });
  const down = await runtime.dispatchTask(room, qa, {
    prompt: 'Run integration tests',
    routeMode: 'delegated',
    dependsOn: [up.task.id],
    isolateWorktree: false,
    async: true,
  });

  await waitFor(
    () => store.getTask(down.task.id)?.status === 'failed',
    'downstream task should fail fast on semantic blocked upstream with 0 changed files',
  );
  assert.equal(qaStarted, false);
  assert.match(
    store.getTask(down.task.id)?.error ?? '',
    /交付结论为受阻且无业务改动/,
  );
});

test('downstream dependsOn QA runs in auto-synthesized integration worktree, preserves integratedFrom across rework, and merges cleanly', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-integrated-qa-'));
  const repoDir = join(root, 'repo');
  execFileSync('git', ['init', '-q', repoDir]);
  writeFileSync(join(repoDir, 'base.js'), 'export const base = true;\n', 'utf8');
  execFileSync('git', ['add', 'base.js'], { cwd: repoDir });
  execFileSync(
    'git',
    [
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=Test',
      'commit',
      '-qm',
      'init',
    ],
    { cwd: repoDir },
  );

  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {}, invalidate() {} };
  const watchdog = new WatchdogService(store, gateway);
  const worktree = new WorktreeService({ syncRoomToDir: async () => {} });
  const memory = {
    buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async (_r, _a, _id, output) => ({
      cleanedOutput: output ?? '',
      notesAdded: 0,
    }),
  };
  const runtime = new RuntimeService(gateway, store, worktree, watchdog, memory);

  const lead = { id: 'lead', name: '主管', title: 'Lead', provider: 'codex', roleType: 'lead' };
  const be = {
    id: 'be',
    name: '周后端',
    title: '后端工程师',
    provider: 'codex',
    roleType: 'worker',
    model: 'claude-sonnet-4-6',
  };
  const fe = {
    id: 'fe',
    name: '林前端',
    title: '前端工程师',
    provider: 'codex',
    roleType: 'worker',
    model: 'claude-sonnet-4-6',
  };
  const qa = {
    id: 'qa',
    name: '陈质检',
    title: '测试与质量保证',
    provider: 'codex',
    roleType: 'worker',
    model: 'claude-opus-5-5',
  };
  const room = {
    id: 'int-qa-room',
    folderPath: repoDir,
    leadAgentId: 'lead',
    agents: [lead, be, fe, qa],
    updatedAt: new Date().toISOString(),
  };

  let qaAttempts = 0;
  let qaReviews = 0;
  let qaSawBothUpstreams = false;
  let qaTeamBrief = '';

  runtime.setAdapter('codex', {
    async runTask(req) {
      if (req.readOnlyReview) {
        if (req.agent.id !== 'qa') {
          qaReviews += 1;
          return {
            success: true,
            output:
              qaReviews === 1
                ? '<office-review>{"verdict":"changes_requested","issues":["add edge case"],"evidence":["checked integration.test.mjs"]}</office-review>'
                : '<office-review>{"verdict":"passed","issues":[],"evidence":["verified integration.test.mjs"]}</office-review>',
          };
        }
        return {
          success: true,
          output:
            '<office-review>{"verdict":"passed","issues":[],"evidence":["verified upstream file"]}</office-review>',
        };
      }
      if (req.agent.id === 'be') {
        writeFileSync(join(req.workingDir, 'store.js'), 'export const BE = 1;\n');
        return { success: true, output: '[交付报告]\n结论：完成后端\n改动：store.js\n验证：ok\n遗留问题：无' };
      }
      if (req.agent.id === 'fe') {
        writeFileSync(join(req.workingDir, 'ui.js'), 'export const FE = 2;\n');
        return { success: true, output: '[交付报告]\n结论：完成前端\n改动：ui.js\n验证：ok\n遗留问题：无' };
      }
      qaAttempts += 1;
      if (qaAttempts === 1) {
        qaTeamBrief = req.teamBrief ?? '';
      }
      const { existsSync: hasFile } = await import('node:fs');
      qaSawBothUpstreams =
        hasFile(join(req.workingDir, 'store.js')) &&
        hasFile(join(req.workingDir, 'ui.js'));
      writeFileSync(
        join(req.workingDir, 'integration.test.mjs'),
        `export const attempt = ${qaAttempts};\n`,
      );
      return {
        success: true,
        output: '[交付报告]\n结论：完成集成测试\n改动：integration.test.mjs\n验证：18/18\n遗留问题：无',
      };
    },
    async stopTask() {},
  });

  t.after(async () => {
    await runtime.onModuleDestroy();
    store.onModuleDestroy();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const now = new Date().toISOString();
  store.createTask({
    id: 'lead-int',
    roomId: room.id,
    agentId: lead.id,
    agentName: lead.name,
    provider: 'codex',
    routeMode: 'router',
    prompt: '全栈需求',
    status: 'running',
    heartbeatAt: now,
    createdAt: now,
  });

  const beTask = await runtime.dispatchTask(room, be, {
    prompt: 'Backend work',
    routeMode: 'delegated',
    parentTaskId: 'lead-int',
    async: true,
  });
  const feTask = await runtime.dispatchTask(room, fe, {
    prompt: 'Frontend work',
    routeMode: 'delegated',
    parentTaskId: 'lead-int',
    async: true,
  });
  const qaTask = await runtime.dispatchTask(room, qa, {
    prompt: 'Integration QA',
    routeMode: 'delegated',
    parentTaskId: 'lead-int',
    dependsOn: [beTask.task.id, feTask.task.id],
    async: true,
  });

  const waited = await runtime.waitForTasks(room, {
    taskIds: [beTask.task.id, feTask.task.id, qaTask.task.id],
    waiterTaskId: 'lead-int',
    timeoutMs: 20_000,
  });
  assert.equal(waited.allCompleted, true);
  assert.equal(qaSawBothUpstreams, true, 'QA must see both upstream edits natively in-place');
  assert.match(qaTeamBrief, /已自动合成到你当前隔离工作树的基线/);

  const qaReceipt = waited.tasks.find((item) => item.id === qaTask.task.id);
  assert.equal(qaReceipt.review?.status, 'passed');
  assert.equal(qaReceipt.review?.round, 2);
  assert.deepEqual(
    [...(qaReceipt.integratedFrom ?? [])].sort(),
    [beTask.task.id, feTask.task.id].sort(),
  );
  assert.deepEqual(qaReceipt.changedFiles, [
    { status: 'A', path: 'integration.test.mjs' },
  ]);

  const qaDetail = await runtime.getTaskDetail(room.id, qaReceipt.effectiveTaskId);
  assert.deepEqual(
    [...(qaDetail.task.integratedFrom ?? [])].sort(),
    [beTask.task.id, feTask.task.id].sort(),
  );
  const leadDetail = await runtime.getTaskDetail(room.id, 'lead-int');
  const qaChildNode = leadDetail.lineage?.children.find(
    (node) => node.id === qaTask.task.id,
  );
  assert.equal(qaChildNode?.integratedFromCount, 2);

  // Merge BE, FE, and QA (after fallback cross-model review passed) cleanly onto main.
  assert.equal((await runtime.mergeTaskWorktree(room, beTask.task.id)).merged, true);
  assert.equal((await runtime.mergeTaskWorktree(room, feTask.task.id)).merged, true);
  const qaMerge = await runtime.mergeTaskWorktree(room, qaReceipt.effectiveTaskId);
  assert.equal(qaMerge.merged, true, qaMerge.message);
  assert.deepEqual(qaMerge.appliedFiles, ['A integration.test.mjs']);
});
