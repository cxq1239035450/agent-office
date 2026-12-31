// This module is preloaded into the disposable API child only. No test routes or
// adapter switches are compiled into the application or the packaged server.
const {
  RuntimeService,
} = require('../../apps/server/dist/runtime/runtime.service.js');
const { writeFileSync, realpathSync } = require('node:fs');
const { join, sep } = require('node:path');
const original = RuntimeService.prototype.onModuleInit;
RuntimeService.prototype.onModuleInit = function () {
  original.call(this);
  const requestApproval = this.requestApproval.bind(this);
  for (const provider of ['codex', 'claude', 'antigravity', 'factory']) {
    this.setAdapter(provider, {
      provider,
      async checkAvailable() {
        return {
          available: true,
          models:
            provider === 'claude'
              ? [{ id: 'sonnet', label: 'Claude Sonnet' }]
              : [],
        };
      },
      async stop() {},
      async runTask(req, _onEvent, onOutput) {
        const sessionId = req.sessionId ?? 'local-' + req.taskId;
        req.onSessionId?.(sessionId);
        const result = (output, success = true) => {
          onOutput?.(JSON.stringify({ type: 'result', result: output }) + '\n');
          return {
            output,
            success,
            sessionId,
            error: success ? undefined : output,
          };
        };
        if (req.readOnlyReview)
          return result(
            '<office-review>{"verdict":"passed","issues":[],"evidence":["verified example.txt"]}</office-review>',
          );
        if (req.prompt.includes('[服务中断后继续]'))
          return result(
            req.sessionId ? '已核对原会话并续办' : '已在新会话核对',
          );
        if (req.prompt.includes('等待审批')) {
          const answer = await requestApproval(req.room, req.agent, {
            taskId: req.taskId,
            question: '确认演示操作？',
            wait: true,
            timeoutMs: 120000,
          });
          return result(
            answer.status === 'approved' ? '已收到批准' : '未获批准',
          );
        }
        if (provider === 'codex' && req.prompt.includes('模拟网络错误'))
          return result('fetch failed: ECONNRESET', false);
        if (req.prompt.includes('模拟错误'))
          return result('演示执行失败', false);
        if (req.prompt.includes('修改示例文件')) {
          const root = realpathSync(process.env.OFFICE_E2E_ROOT);
          const target = realpathSync(req.workingDir);
          if (
            !target.startsWith(root + sep) ||
            target === realpathSync(req.room.folderPath)
          )
            throw new Error('Missing isolated test worktree');
          writeFileSync(join(target, 'example.txt'), 'after\n');
          return result('已更新示例文件');
        }
        return result('测试回复 · ' + provider);
      },
    });
  }
};
