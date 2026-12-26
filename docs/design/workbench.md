# 工作台、蜂巢协作与交付验收

用户可以从左栏回到原始目标，在同一条对话里看分工、进度和交付证据。主管和专员沿用现有的本地 CLI、文件夹权限和任务队列。工作台和 2D 办公室共享目标，直接给专员的指令和向大楼群发的指令各自保留草稿。

## 参考与取舍

| 参考资料 | 采用的做法 | 在 Agent Office 中的实现 |
| --- | --- | --- |
| OpenAI [Codex 桌面应用](https://openai.com/index/introducing-the-codex-app/) 与 [App Server](https://openai.com/index/unlocking-the-codex-harness/) | 按项目组织并行对话，把会话、一次请求及其执行项区分开 | 工作区和成员决定会话，用户目标对应一轮请求。最近任务只列原目标，派单和返工的状态汇总到原目标。 |
| Anthropic [Claude Code 团队](https://code.claude.com/docs/en/agent-teams) 与 [子代理](https://code.claude.com/docs/en/sub-agents) | 给独立任务划分职责、上下文和依赖，向协调者回传可用的结果 | 主管批量分工，专员按文件边界独立执行。下游简报给多个依赖分配篇幅，详细日志按需调取。 |
| Google [Antigravity Walkthrough](https://antigravity.google/docs/walkthrough/) 与 [agy CLI](https://antigravity.google/docs/cheatsheet/?tab=cli) | 将改动与验证结果集中交给使用者核对 | 交付摘要分列专员自述、工作树文件、自动检查和独立复查，支持复制与打开对应任务。 |

上述资料用于设计工作流。当前可选执行引擎为 Codex、Antigravity 和 Factory。Claude Code 的协作方式可供参考，本轮未增加模型接入、外部服务或鉴权要求。

## 一条目标的生命周期

1. 在左栏选择工作区或成员。发送任务时，工作区和成员共同确定草稿与队列。只有提交请求未返回时防止重复提交。成员忙时，下一条指令可加入该成员队列，仍可停止当前任务或取消排队。
2. 主管按目标决定是否拆分。蜂巢批次由 `delegate_batch` 派给 2–8 位不同专员，先检查人员和完全相同的文件声明。有依赖的工作用 `delegate_task` 的 `dependsOn` 串联。尚未提交过的 Git 项目可能回退到主目录串行执行。收到 `queueNotice` 即表示任务已经受理。
3. `wait_for_tasks` 等待已受理的任务。专员接收有界简报，多个上游共享 12,000 字符的上下文预算，另附交付格式。较长的报告优先保留任务标识、工作树合并状态、结论、风险与自述验证。需要全文时，可使用原任务 ID 调用 `recall_task_log`。
4. `StateStoreService` 继续持久化任务、依赖、检查和复查记录。`buildDeliverySummary` 按需读取同一份记录，沿同一工作区、同一执行人的合法返工链接查找最终版本，保留原目标和依赖。独立复查与返工不会增加派单总数。
5. 工作台和手机端使用 `GET /api/rooms/:roomId/tasks/:taskId/delivery`。恢复上下文的主管可以调用 `check_task_status`，传入 `{"taskId":"原任务ID","view":"delivery"}`。两者读取同一份摘要。未指定 `view` 的 MCP 调用保留原有行为。
6. 对话卡片和搜索使用当前任务快照。打开摘要时请求一次，相关任务变化时更新，关闭时取消在途请求。只读预览使用本地示例。摘要不启动模型、读取原始日志、写入工作树或新增数据表。

## 如何判断是否可交付

- **已回执**包含失败、超时、取消、需要修改等已结束的结果。仍在排队、等待审批、复查或返工的任务不会记为已回执。
- **专员自述**来自最终回复里的验证字段。**变更文件**来自工作树快照。**自动检查**列出实际检查结果，无法确认的检查单独标注。
- **复查通过**需要匹配到该版本的独立复查任务和依据。缺失证明时显示受阻。是否允许合并仍由后端针对当前版本检查，用户通过原有流程确认。
- 最近任务最多显示当前快照中最新的 6 个目标，旧记录仍可通过成员历史查看。单次摘要最多展示 64 个分工和每个分工的 20 条文件记录，计数保留完整范围。较长内容会截断，可打开任务详情继续核对。

## 停止项目检查

一条检查命令只管理自己启动的进程。Windows 版使用 [Job Object](https://learn.microsoft.com/windows/win32/procthread/job-objects) 将包管理器和后续子进程关联，由 [proc-safe](https://github.com/openclaw/proc-safe/blob/main/docs/windows-job.md) 提供绑定。启动后立即核对父进程并绑定句柄。停止检查会终止该组，命令退出会释放组内遗留的后台进程。其他任务和用户终端各自独立。系统不支持绑定时沿用进程树停止方式，类 Unix 系统保留原有的独立进程组。

项目检查被停止后，验收状态为「受阻」。系统不会再启动复查员，需重新复查才能确认交付。
