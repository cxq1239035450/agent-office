# 开发与独立模型测试

Mastra Studio 的 `/workflows` 注册了 `development-independent-test`。`/scorers` 是模型评分页面，不是代码测试流程。

流程：选择不同模型 → 开发 → 独立测试 → 验收。`testOnly: true` 可跳过开发步骤，直接检查当前代码。测试成员自动从同一工作室选择，也可填写 `testerId`。

前提：Office 后端已启动（默认 `http://127.0.0.1:3001`，可通过 `AGENT_OFFICE_API_URL` 修改），工作室至少有两个可用的 Codex/Antigravity/Factory **worker**，且明确配置了不同的模型。custom: 和 latest 别名无法证明底层模型不同，不参与独立模型选择。无需为 Studio 单独购买或配置模型 API Key，开发和测试复用 Office 的 CLI 登录配置。

在当前 Mastra Studio 的 Workflows 页面打开流程，输入：

```json
{
  "roomId": "工作室ID",
  "developerId": "开发专员ID",
  "goal": "具体需求、修改范围和可验证的验收标准",
  "testOnly": false
}
```

成员 ID 可从 Office `GET /api/rooms` 查看。省略 `testerId` 时选择第一个可用的不同模型专员；不存在时立即失败，不会偷偷使用同一个模型。

两步在工作室根目录顺序运行，使用新的 delegated 会话，不创建独立 worktree，因此测试可以看到开发产生的未提交改动。运行期间请避免其他任务同时修改此目录。测试职责通过提示词约束为检查、不修改产品代码；这不是文件系统只读沙箱。

测试报告必须包含真实执行命令、退出码、输出摘要和问题列表。失败、阻塞、空报告或格式错误都不能通过。报告内容来自测试模型，结构校验不能代替命令日志审计，可通过输出中的任务 ID 在 Office 查看原始日志。

失败后修复代码，填写相同需求并设置 `testOnly: true` 重跑；验收步骤没有人工“强制通过”开关。API 调用和步骤不自动重试，服务重启也不自动重放中断流程，避免重复改动。连接超时不代表 Office 任务已取消，重跑前先检查 Office 任务状态。Studio 使用 SQLite 保存运行记录，`AGENT_OFFICE_STUDIO_DB` 可指定固定数据库路径。

**作用范围**：通过这个工作流发起的开发必经独立测试；不会自动拦截 Office 普通聊天、其他工作流或外部编辑器中的所有开发。后续开发请统一从此流程发起，或完成后运行 testOnly。

此目录依赖独立安装：`npm --prefix integrations/mastra-runtime install --omit=dev`。保留现有 Mastra CLI 启动方式，确保加载的是本目录的 `src/mastra/index.ts`；若现有服务未热更新，需要重启该 Mastra 服务。
