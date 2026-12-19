import './fixtures/local-only.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('Folder Long-Term Memory, In-Flow Self-Optimization, Approval Feedback & Worktree Merge', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agent-office-mem-'));
  const dataDir = join(tempRoot, 'data');
  const repoDir = join(tempRoot, 'standalone-repo');

  process.env.AGENT_OFFICE_DATA_DIR = dataDir;

  const {
    StateStoreService,
  } = require('../apps/server/dist/store/state-store.service.js');
  const {
    MemoryService,
  } = require('../apps/server/dist/memory/memory.service.js');
  const {
    ConfigSyncService,
  } = require('../apps/server/dist/sync/config-sync.service.js');
  const {
    RoomsService,
  } = require('../apps/server/dist/rooms/rooms.service.js');
  const {
    WorktreeService,
  } = require('../apps/server/dist/runtime/worktree.service.js');
  const {
    WatchdogService,
  } = require('../apps/server/dist/runtime/watchdog.service.js');
  const {
    RuntimeService,
  } = require('../apps/server/dist/runtime/runtime.service.js');

  let stateStore;
  try {
    execFileSync('git', ['init', repoDir], { stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
    });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    writeFileSync(
      join(repoDir, 'page.tsx'),
      'export default function Home() { return <h1>Old</h1>; }\n',
      'utf-8',
    );
    execFileSync('git', ['add', 'page.tsx'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init standalone repo'], {
      cwd: repoDir,
    });

    const mockGateway = { broadcast() {} };
    stateStore = new StateStoreService(dataDir);
    await stateStore.onModuleInit();
    const memoryService = new MemoryService();
    const configSync = new ConfigSyncService();
    const roomsService = new RoomsService(
      configSync,
      stateStore,
      memoryService,
    );
    await roomsService.onModuleInit();
    const worktreeService = new WorktreeService(configSync);
    const watchdog = new WatchdogService(stateStore, mockGateway);
    const runtime = new RuntimeService(
      mockGateway,
      stateStore,
      worktreeService,
      watchdog,
      memoryService,
    );

    // 1. Create Standalone Site Optimization Studio bound to repoDir + previewUrl
    const studio = await roomsService.createStandaloneSiteStudio({
      name: '独立站增长与优化室',
      folderPath: repoDir,
      previewUrl: 'http://127.0.0.1:3002/zh',
    });

    assert.equal(studio.agents.length, 6);
    assert.equal(studio.previewUrl, 'http://127.0.0.1:3002/zh');
    assert.ok(
      existsSync(join(repoDir, '.agent-office', 'memory', 'shared.md')),
    );
    assert.ok(
      existsSync(
        join(repoDir, '.agent-office', 'agents', 'lead', 'playbook.md'),
      ),
    );
    assert.ok(
      existsSync(
        join(repoDir, '.agent-office', 'agents', 'seo-geo', 'memory.md'),
      ),
    );

    // 2. Mock Codex adapter to verify memoryContext injection & post-task self-optimization reflection
    const capturedRequests = [];
    runtime.setAdapter('codex', {
      provider: 'codex',
      async checkAvailable() {
        return { available: true, version: 'mock-codex' };
      },
      async runTask(req) {
        capturedRequests.push(req);
        if (req.readOnlyReview)
          return {
            success: true,
            output:
              '<office-review>{"verdict":"passed","issues":[],"evidence":["page.tsx and seo-schema.json verified"]}</office-review>',
          };
        if (req.workingDir !== repoDir) {
          writeFileSync(
            join(req.workingDir, 'page.tsx'),
            'export default function Home() { return <h1>Optimized /zh</h1>; }\n',
            'utf-8',
          );
          writeFileSync(
            join(req.workingDir, 'seo-schema.json'),
            '{"@context":"https://schema.org"}\n',
            'utf-8',
          );
        }
        return {
          success: true,
          sessionId: `sess-${req.agent.id}`,
          output: [
            '已完成首屏性能与结构化数据改造。',
            '<!-- MEMORY_NOTE: 首屏组件位于 page.tsx，已补充 Schema.org JSON-LD -->',
            '<!-- SHARED_MEMORY: 新增 seo-schema.json 存放结构化数据模板 -->',
            '<!-- PLAYBOOK_RULE: 修改多语言页面后必须检查 /zh canonical 标签 -->',
          ].join('\n'),
        };
      },
      async stopTask() {},
    });

    const perfWorker = studio.agents.find((a) => a.id === 'perf-eng');
    assert.ok(perfWorker);

    const { task: finishedTask } = await runtime.dispatchTask(
      studio,
      perfWorker,
      {
        prompt: '优化首屏性能并补充结构化数据',
        routeMode: 'pass_through',
        isolateWorktree: true,
        async: false,
      },
    );

    // Verify pre-flight memory context was injected
    const acceptance = await runtime.waitForTasks(studio, {
      taskIds: [finishedTask.id],
      timeoutMs: 15000,
    });
    assert.equal(
      acceptance.tasks[0].review?.status,
      'passed',
      JSON.stringify(acceptance.tasks[0].review),
    );
    assert.equal(capturedRequests.length, 2);
    assert.equal(capturedRequests[1].agent.id, 'qa-inspector');
    assert.equal(
      capturedRequests[1].workingDir,
      capturedRequests[0].workingDir,
    );
    assert.equal(
      stateStore.getAgentSession(studio.id, 'qa-inspector'),
      undefined,
    );
    assert.match(
      capturedRequests[0].memoryContext ?? '',
      /http:\/\/127\.0\.0\.1:3002\/zh/,
    );
    assert.match(capturedRequests[0].memoryContext ?? '', /perf-eng/);

    // Verify HTML reflection tags were stripped from inline summary & persisted into agent's folder
    assert.doesNotMatch(finishedTask.summary ?? '', /MEMORY_NOTE/);
    const snap = await memoryService.getAgentMemorySnapshot(
      studio,
      'perf-eng',
      {
        sessionId: finishedTask.sessionId,
      },
    );
    assert.match(snap.memory, /首屏组件位于 page\.tsx/);
    assert.match(snap.sharedMemory, /新增 seo-schema\.json/);
    assert.match(snap.playbook, /必须检查 \/zh canonical 标签/);
    assert.equal(snap.recentLessons.length, 3);
    assert.equal(snap.hasActiveSession, true);

    // 3. Verify human rejection feedback automatically writes into pitfall memory
    const approval = await runtime.requestApproval(studio, perfWorker, {
      question: '是否清空旧版媒体缓存目录？',
      wait: false,
    });
    runtime.resolveApproval(
      studio,
      approval.id,
      'rejected',
      '严禁删除任何历史媒体文件',
    );
    // The feedback write is fire-and-forget, so poll instead of assuming a fixed delay.
    let snapAfterReject;
    for (const deadline = Date.now() + 5000; ;) {
      snapAfterReject = await memoryService.getAgentMemorySnapshot(
        studio,
        'perf-eng',
      );
      if (
        /严禁删除任何历史媒体文件/.test(snapAfterReject.memory) ||
        Date.now() > deadline
      )
        break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.match(snapAfterReject.memory, /严禁删除任何历史媒体文件/);

    // 4. Verify Worktree Diff & 1-Click Merge back to main workspace folder
    const diffRes = await worktreeService.getWorktreeDiff(
      finishedTask.id,
      finishedTask.worktreePath,
      finishedTask.worktreeBranch,
    );
    assert.equal(diffRes.files.length, 2);
    assert.match(diffRes.diffText, /Optimized \/zh/);

    const mergeRes = await runtime.mergeTaskWorktree(studio, finishedTask.id);
    assert.equal(mergeRes.merged, true);
    assert.equal(mergeRes.appliedFiles.length, 2);
    assert.match(
      readFileSync(join(repoDir, 'page.tsx'), 'utf-8'),
      /Optimized \/zh/,
    );
    assert.ok(existsSync(join(repoDir, 'seo-schema.json')));

    // 5. Verify short-term session reset preserves folder long-term memory
    runtime.resetAgentSession(studio, 'perf-eng');
    assert.equal(stateStore.getAgentSession(studio.id, 'perf-eng'), undefined);
    const snapAfterReset = await memoryService.getAgentMemorySnapshot(
      studio,
      'perf-eng',
    );
    assert.match(snapAfterReset.memory, /首屏组件位于 page\.tsx/);
  } finally {
    stateStore?.onModuleDestroy();
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows file lock cleanup race
    }
  }
});
