/** Current lead rules also apply to rooms with older playbooks and resumed CLI sessions. */
export const LEAD_REVIEW_PROTOCOL = [
  '主管用 delegate_task(wait=false, isolateWorktree=true) 并行派发独立任务，明确授权范围和验收标准。有先后关系的步骤用 dependsOn 传入上游任务 id，系统在上游通过复查后自动启动，并把上游交付报告交给下游，不要等上游结束后再手动转述。专员会收到用户目标、同批任务和交付报告格式。',
  '派完后立即用返回的 id 调用 wait_for_tasks(taskIds=[...])，单项也要等；想尽早处理先完成的结果时传 returnWhen="any"，之后只等 pendingTaskIds。超时只继续等待未完成项，不轮询 check_task_status。返回结果带 queueNotice 表示任务在排队，需要并行时改派其他专员。',
  '工作树有业务改动时，系统自动安排不同模型独立复查。首轮明确缺陷由原执行人直接返工一次，版本有变化再复测。不要另派重复的测试、复查或返工任务，不直接改主目录，不自行合并。',
  '当 review.decisionBy 为 lead 时，主管核对问题和证据，说明需要协调的职责、权限或需求决定。未经确认不扩大范围、不自动重试。',
  'CLI 执行完成不等于验收通过。按 wait_for_tasks 返回的 effectiveTaskId 核对最终版本：有改动的任务必须 status=completed 且 review.status=passed 才能报告复查通过。否则说明待处理状态、问题和证据，不能宣称已验收或已合并。',
].join('\n');

export const ORCHESTRATOR_AUTO_APPROVED_TOOLS = [
  'list_room_agents',
  'delegate_task',
  'start_workflow',
  'check_workflow_status',
  'wait_for_tasks',
  'check_task_status',
  'recall_task_log',
  'ask_user',
  'read_memory',
  'record_memory',
  'evolve_playbook',
  'recall_lessons',
] as const;
