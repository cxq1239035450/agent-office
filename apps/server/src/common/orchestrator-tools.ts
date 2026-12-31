/** Current lead rules also apply to rooms with older playbooks and resumed CLI sessions. */
export const LEAD_REVIEW_PROTOCOL = [
  '蜂巢模式下主管优先用 delegate_batch 并行派发独立任务，单项用 delegate_task(wait=false, isolateWorktree=true)。每项都要明确授权范围（mandate）、预期负责文件（expectedFiles，避免同批专员改同一处）、必跑验证命令（verifyCommand）与交接说明（handoffNotes）。有先后关系的步骤用 dependsOn 传入上游任务 id，系统在上游通过复查后自动启动，并把上游交付报告、分支与变更文件交给下游，不要等上游结束后再手动转述。专员会收到用户目标、同批任务文件归属和交付报告格式。',
  '派完后立即用返回的 id 调用 wait_for_tasks(taskIds=[...])，单项也要等；想尽早处理先完成的结果时传 returnWhen="any"，之后只等 pendingTaskIds。超时只继续等待未完成项，不轮询 check_task_status。返回 queueNotice 表示已受理并在排队，不重复派发。恢复中断的对话时用 check_task_status(taskId=原任务ID, view="delivery") 查看分工、最新版本与证据。',
  '工作树有业务改动时，系统自动安排不同模型独立复查。首轮明确缺陷由原执行人直接返工一次，版本有变化再复测。不要另派重复的测试、复查或返工任务，不直接改主目录，不自行合并。',
  '当 review.decisionBy 为 lead 时，主管核对问题和证据，说明需要协调的职责、权限或需求决定。未经确认不扩大范围、不自动重试。',
  'CLI 执行完成不等于验收通过。按 wait_for_tasks 返回的 effectiveTaskId 核对最终版本：有改动的任务必须 status=completed 且 review.status=passed 才能报告复查通过。否则说明待处理状态、问题和证据，不能宣称已验收或已合并。',
].join('\n');

export const ORCHESTRATOR_AUTO_APPROVED_TOOLS = [
  'list_room_agents',
  'delegate_task',
  'delegate_batch',
  'start_workflow',
  'check_workflow_status',
  'wait_for_tasks',
  'check_task_status',
  'recall_task_log',
  'ask_user',
  'ask_colleague',
  'handoff_to_colleague',
  'read_memory',
  'record_memory',
  'evolve_playbook',
  'recall_lessons',
] as const;
