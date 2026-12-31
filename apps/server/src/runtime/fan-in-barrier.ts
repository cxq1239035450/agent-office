import { randomUUID } from 'node:crypto';
import type {
  AgentProfile,
  RoomConfig,
  TaskRecord,
} from '@agent-office/shared';
import type { OfficeGateway } from '../gateway/office.gateway';
import type { StateStoreService } from '../store/state-store.service';
import {
  isTerminalTaskStatus,
  TERMINAL_SETTLEMENT,
  type TaskSettlement,
} from './task-status';
import {
  formatChangedFilesBrief,
  hasActionableRisk,
  parseDeliveryReport,
  stripHandoffNoise,
} from './team-brief';

/**
 * Insertion-ordered set that evicts its oldest entries beyond `capacity`, so long-running servers
 * keep recent delivery markers instead of forgetting all of them at once.
 */
export class RecentIdSet {
  private readonly ids = new Set<string>();

  constructor(private readonly capacity: number) {}

  get size(): number {
    return this.ids.size;
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): void {
    this.ids.delete(id);
    this.ids.add(id);
    while (this.ids.size > this.capacity) {
      const oldest = this.ids.values().next().value;
      if (oldest === undefined) break;
      this.ids.delete(oldest);
    }
  }
}

/** RuntimeService also enforces this limit for user and automatic turns. */
export const MAX_PROMPT_LENGTH = 64_000;
const MAX_DELIVERED_IDS = 2000;
const GOAL_SUMMARY_MAX = 800;
const WORKER_REPORT_MAX = 2_400;

function clip(text: string | undefined, max: number): string {
  const clean = (text ?? '').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function oneLine(text: string | undefined, max: number): string {
  return clip((text ?? '').replace(/\s+/g, ' '), max);
}

/** Callback that starts the consolidated Lead wake-up turn (implemented by `RuntimeService.dispatchTask`). */
export type LeadWakeDispatcher = (
  room: RoomConfig,
  lead: AgentProfile,
  request: { prompt: string; parentTaskId?: string; sessionId?: string },
) => Promise<unknown>;

interface PendingBarrier {
  room: RoomConfig;
  notifiedIds: Set<string>;
}

export interface LeadRollupEntry {
  original: TaskRecord;
  latest: TaskRecord;
}

/**
 * The assignments reported back under one parent: its delegated children plus the work those
 * assignees handed to colleagues. Questions between colleagues only serve the asker and are left out.
 */
export function listTeamAssignments(
  store: Pick<StateStoreService, 'listChildTasks'>,
  roomId: string,
  parentTaskId: string,
): TaskRecord[] {
  const own = (id: string) =>
    store
      .listChildTasks(roomId, id)
      .filter(
        (t) =>
          t.routeMode === 'delegated' &&
          !t.reviewOf &&
          !t.reworkOf &&
          t.peer?.kind !== 'consult',
      );
  const direct = own(parentTaskId);
  return [
    ...direct,
    ...direct.flatMap((t) => own(t.id).filter((h) => h.peer?.kind === 'handoff')),
  ];
}

/**
 * Builds the consolidated executive rollup handed back to the Lead when N/N delegated workers
 * settle. Includes per-worker status/review/branch/changed-files/delivery or failure diagnostics,
 * partial-failure guidance, and a ready-to-merge checklist.
 */
export function buildLeadWakeupPrompt(input: {
  entries: LeadRollupEntry[];
  parentTask?: TaskRecord;
  /** The task the user gave a specialist directly, when the lead never saw the request. */
  direct?: TaskRecord;
}): string {
  const { entries, parentTask, direct } = input;
  const total = entries.length;
  let completedCount = 0;
  let failedCount = 0;
  let reviewPassed = 0;
  let reviewChangesRequested = 0;
  let reviewBlocked = 0;
  let reviewedTotal = 0;

  const readyToMerge: string[] = [];
  const alreadyMerged: string[] = [];
  const needsAttention: string[] = [];
  const unreviewedChanges: string[] = [];
  const completedNoChanges: string[] = [];

  for (const { latest } of entries) {
    if (latest.status === 'completed') completedCount += 1;
    else failedCount += 1;

    if (latest.review) {
      reviewedTotal += 1;
      if (latest.review.status === 'passed') reviewPassed += 1;
      else if (latest.review.status === 'changes_requested')
        reviewChangesRequested += 1;
      else reviewBlocked += 1;
    }

    if (latest.status !== 'completed') {
      const reason = oneLine(latest.error ?? latest.summary ?? latest.status, 140);
      needsAttention.push(
        `- [执行未完成] ${latest.agentName} (${latest.id}) · 状态 ${latest.status} — ${reason}`,
      );
    } else if (latest.review && latest.review.status !== 'passed') {
      const issue = oneLine(latest.review.issues[0] ?? latest.review.status, 140);
      needsAttention.push(
        `- [验收未通过] ${latest.agentName} (${latest.id}) · 复查 ${latest.review.status} — ${issue}`,
      );
    } else if (latest.mergedAt) {
      alreadyMerged.push(`- [已合并] ${latest.agentName} (${latest.id})`);
    } else if (latest.worktreePath && latest.review?.status === 'passed') {
      const fileCount = latest.changedFiles?.length;
      const countText = fileCount ? ` · ${fileCount} 个文件` : '';
      const branchText = latest.worktreeBranch
        ? ` · 分支 ${latest.worktreeBranch}`
        : '';
      readyToMerge.push(
        `- [可合并，待用户确认] ${latest.agentName} (${latest.id})${branchText}${countText}`,
      );
    } else if (latest.worktreePath) {
      const branchText = latest.worktreeBranch
        ? ` · 分支 ${latest.worktreeBranch}`
        : '';
      unreviewedChanges.push(
        `- [有工作树改动，待复查] ${latest.agentName} (${latest.id})${branchText}`,
      );
    } else {
      completedNoChanges.push(
        `- [已完成，无代码改动] ${latest.agentName} (${latest.id})`,
      );
    }
  }

  const overviewLines = [
    '[执行与验收总览]',
    `- 执行结果：总计 ${total} 项（完成 ${completedCount}，失败/中断 ${failedCount}）`,
  ];
  if (reviewedTotal > 0) {
    overviewLines.push(
      `- 独立验收：共 ${reviewedTotal} 项改动（通过 ${reviewPassed}，需修改 ${reviewChangesRequested}，受阻/失效 ${reviewBlocked}）`,
    );
  }
  const hasFailures =
    failedCount > 0 || reviewChangesRequested > 0 || reviewBlocked > 0;
  if (hasFailures && (completedCount > 0 || reviewPassed > 0)) {
    overviewLines.push(
      '- ⚠ 部分失败处理指引：已通过的成果保留在各自工作树，请勿重复派发已完成项；仅对失败或未通过项说明根因与下一步（重试、调整范围或请用户决策）。',
    );
  } else if (hasFailures) {
    overviewLines.push(
      '- ⚠ 本批任务均未通过或执行失败：请结合失败原因与日志定位根因后再决定下一步，不要宣称已交付。',
    );
  }

  const sections = entries.map(({ original, latest }, idx) => {
    const lines: string[] = [
      `### [${idx + 1}/${total}] ${latest.agentName} (${latest.agentId})`,
      latest.id !== original.id
        ? `- 任务 ID: ${latest.id}（原派单 ${original.id} 的第 ${latest.review?.round ?? 2} 轮返工版本）`
        : `- 任务 ID: ${latest.id}`,
      `- 终态: ${latest.status}${original.dependsOn?.length ? ` | 依赖上游: ${original.dependsOn.join(', ')}` : ''}`,
      ...(original.peer?.kind === 'handoff'
        ? [`- 来源: 由 ${original.peer.fromAgentName} 在执行中转交（任务 ${original.peer.fromTaskId}）`]
        : original.id === direct?.id
          ? ['- 来源: 用户直接指派']
          : []),
    ];

    if (latest.review) {
      const reviewerTag = latest.review.reviewerName
        ? `，复查员 ${latest.review.reviewerName}${latest.review.reviewerModel ? `/${latest.review.reviewerModel}` : ''}`
        : '';
      const checksText = latest.review.checks?.length
        ? `；自动检查 ${latest.review.checks.filter((c) => c.status === 'passed').length}/${latest.review.checks.length} 通过`
        : '';
      const issuesText = latest.review.issues.length
        ? `；问题：${latest.review.issues.join('；').slice(0, 1200)}`
        : '';
      lines.push(
        `- 独立验收：${latest.review.status}（第 ${latest.review.round} 轮${reviewerTag}）${checksText}${issuesText}`,
      );
      if (latest.review.decisionBy === 'lead') {
        lines.push(
          '- 需要主管判断，自动处理已停止。请说明阻塞原因与下一步，不重复派单。',
        );
      }
    }

    if (latest.worktreeBranch) {
      lines.push(
        `- Git Worktree 分支: ${latest.worktreeBranch}${latest.mergedAt ? '（已合并）' : '（未合并）'}`,
      );
    }

    const filesBrief = formatChangedFilesBrief(latest.changedFiles, 15);
    if (filesBrief) {
      lines.push(`- ${filesBrief}`);
    }

    if (latest.status !== 'completed') {
      const reason = stripHandoffNoise(
        latest.error ?? latest.summary ?? '(无错误信息)',
      );
      lines.push(`- 错误详情: ${clip(reason, 1000)}`);
      lines.push(
        `- 排查日志: 调用 recall_task_log(taskId="${latest.id}", grep="error")${latest.logPath ? `（溢写日志句柄: ${latest.logPath}）` : ''}`,
      );
    } else {
      if (latest.logPath) {
        lines.push(
          `- 溢写日志句柄 (Spill Log): ${latest.logPath}（按需调用 recall_task_log(taskId="${latest.id}")）`,
        );
      }
      const cleanedReport = latest.report
        ? clip(stripHandoffNoise(latest.report), WORKER_REPORT_MAX)
        : undefined;
      const cleanedSummary = stripHandoffNoise(latest.summary);
      lines.push(
        cleanedReport
          ? `- 交付报告:\n${cleanedReport}`
          : `- Inline 摘要:\n${cleanedSummary || '(无摘要输出)'}`,
      );
      const parsed = parseDeliveryReport(latest.report ?? latest.summary);
      if (parsed && hasActionableRisk(parsed.risks)) {
        lines.push(`- ⚠ 遗留风险/待决策: ${oneLine(parsed.risks, 300)}`);
      }
    }

    return lines.join('\n');
  });

  const checklistLines = [
    '[待合并与后续检查清单]',
    ...readyToMerge,
    ...alreadyMerged,
    ...unreviewedChanges,
    ...completedNoChanges,
    ...needsAttention,
  ];

  const header = [
    `[团队任务全部回执汇总 (${total}/${total})]`,
    ...(parentTask
      ? [`原主管任务目标: ${clip(stripHandoffNoise(parentTask.prompt), GOAL_SUMMARY_MAX)}`]
      : []),
    ...(direct
      ? [
          `来源: 用户把任务直接交给了 ${direct.agentName}${total > 1 ? '，过程中又转交给了同事' : ''}，没有经过你。请向用户汇总下面的全部结果。只做汇总，不派发新任务，不修改文件。`,
          `用户的原始指令: ${clip(stripHandoffNoise(direct.prompt), GOAL_SUMMARY_MAX)}`,
        ]
      : []),
    '',
    overviewLines.join('\n'),
    '',
  ].join('\n');
  const footer = '执行完成不代表验收通过。请分别汇报执行状态、复查结论、待合并清单和阻塞问题；未通过的改动不得称为已交付，不要自行合并主目录。需要原始输出可调用 recall_task_log。';
  const full = [header, ...sections, '', ...checklistLines, '', footer].join('\n');
  if (full.length <= MAX_PROMPT_LENGTH) return full;

  // Preserve identity and verdicts across the entire batch before allocating
  // the remaining budget fairly to details. Never chop off the final warning.
  const note = '回执较长，以下为摘要。请按任务 ID 使用 check_task_status 核对完整报告、风险与复查证据。';
  const budget = MAX_PROMPT_LENGTH - header.length - footer.length - note.length - 4;
  const rows = entries.map(({original, latest}) =>
    [latest.id, latest.status, latest.review?.status, latest.mergedAt && '已合并',
      original.id !== latest.id && `原任务 ${original.id}`].filter(Boolean).join(' · '));
  const allowance = Math.floor((budget - rows.join('\n').length) / Math.max(total, 1));
  const compact = rows.map((row, i) => {
    if (allowance < 5) return row;
    const task = entries[i].latest;
    const body = task.error || task.review?.issues[0] || task.report || task.summary;
    return row + ' · ' + oneLine(`${task.agentName} ${stripHandoffNoise(body)}`, allowance - 3);
  });
  return [header, note, clip(compact.join('\n'), budget), footer].join('\n');
}

/**
 * Fan-In CountDownLatch for Lead turns that exited while delegated workers were still running.
 * Once every child of the parent task is terminal (and none were already delivered through
 * `wait_for_tasks`), the Lead is re-dispatched once with a consolidated report.
 * State lives in memory only; after a restart interrupted tasks are failed by store recovery.
 */
export class FanInBarrierCoordinator {
  /** Child task IDs whose completion was already delivered to a Lead (wait_for_tasks or wake-up). */
  private readonly delivered = new RecentIdSet(MAX_DELIVERED_IDS);
  private readonly pending = new Map<string, PendingBarrier>();
  private evaluationScheduled = false;
  private readonly waking = new Set<string>();

  constructor(
    private readonly gateway: OfficeGateway,
    private readonly stateStore: StateStoreService,
    private readonly dispatchLeadWake: LeadWakeDispatcher,
    private readonly settlement: TaskSettlement = TERMINAL_SETTLEMENT,
    /** Re-reads the room so a wake-up targets the current Lead/agents rather than a stale snapshot. */
    private readonly resolveRoom: (room: RoomConfig) => RoomConfig = (room) =>
      room,
  ) {}

  get pendingCount(): number {
    return this.pending.size;
  }

  markDelivered(ids: Iterable<string>): void {
    for (const id of ids) this.delivered.add(id);
  }

  isDelivered(id: string): boolean {
    return this.delivered.has(id);
  }

  /** Whether a Lead turn is still waiting on this parent task's delegated children. */
  isPending(parentTaskId: string): boolean {
    return this.pending.has(parentTaskId);
  }

  /** Only worker assignments belong to a parent Lead barrier (never router wakeups or review/rework children). */
  private listDelegatedChildren(
    roomId: string,
    parentTaskId: string,
  ): TaskRecord[] {
    return listTeamAssignments(this.stateStore, roomId, parentTaskId);
  }

  /**
   * Drops barriers so a stopped Lead is not woken later. Without `parentTaskId` every barrier
   * owned by that Lead in the room is dropped.
   */
  dropForLead(
    roomId: string,
    leadAgentId: string,
    parentTaskId?: string,
  ): void {
    for (const [parentId, entry] of Array.from(this.pending.entries())) {
      if (
        entry.room.id === roomId &&
        entry.room.leadAgentId === leadAgentId &&
        (!parentTaskId || parentId === parentTaskId)
      ) {
        this.pending.delete(parentId);
      }
    }
  }

  drop(parentTaskId: string): void {
    this.pending.delete(parentTaskId);
  }

  dropRoom(roomId: string): void {
    for (const [parentId, entry] of Array.from(this.pending.entries())) {
      if (entry.room.id === roomId) this.pending.delete(parentId);
    }
  }

  clear(): void {
    this.pending.clear();
  }

  register(snapshot: RoomConfig, parentTaskId: string): void {
    const room = this.resolveRoom(snapshot);
    const siblings = this.listDelegatedChildren(room.id, parentTaskId);
    if (siblings.length === 0) return;
    if (siblings.every((s) => this.delivered.has(s.id))) return;

    const existing = this.pending.get(parentTaskId);
    if (existing) {
      existing.room = room;
    } else {
      this.pending.set(parentTaskId, {
        room,
        notifiedIds: new Set(
          siblings.filter((s) => this.settlement.settled(s)).map((s) => s.id),
        ),
      });
    }

    const activeCount = siblings.filter(
      (s) => !this.settlement.settled(s),
    ).length;
    const doneCount = siblings.length - activeCount;
    const lead = room.agents.find((a) => a.id === room.leadAgentId);
    if (activeCount > 0 && lead) {
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        roomId: room.id,
        agentId: lead.id,
        provider: lead.provider,
        taskId: parentTaskId,
        status: 'delegating',
        bubbleText: `等待团队回执 (${doneCount}/${siblings.length})，集齐后自动唤醒…`,
      });
    } else if (activeCount === 0) {
      this.evaluate();
    }
  }

  /**
   * Coalesces bursts of state changes (one per `updateTask`) into a single evaluation per
   * microtask, so N workers finishing together cost one batch of queries.
   */
  scheduleEvaluation(): void {
    if (this.pending.size === 0 || this.evaluationScheduled) return;
    this.evaluationScheduled = true;
    queueMicrotask(() => {
      this.evaluationScheduled = false;
      try {
        this.evaluate();
      } catch {
        // Store may be closed during shutdown; barriers are best-effort
      }
    });
  }

  evaluate(): void {
    if (this.pending.size === 0) return;
    const parents = new Map(
      this.stateStore
        .getTasksByIds(Array.from(this.pending.keys()))
        .map((t) => [t.id, t] as const),
    );

    for (const [parentTaskId, entry] of Array.from(this.pending.entries())) {
      const parentTask = parents.get(parentTaskId);
      // Only wake via session-resume fallback AFTER the parent router turn itself has exited
      if (parentTask && !isTerminalTaskStatus(parentTask.status)) continue;
      if (parentTask?.status === 'cancelled') {
        this.pending.delete(parentTaskId);
        continue;
      }

      entry.room = this.resolveRoom(entry.room);
      const siblings = this.listDelegatedChildren(entry.room.id, parentTaskId);
      if (siblings.length === 0) {
        this.pending.delete(parentTaskId);
        continue;
      }

      const newlyDone = siblings.filter(
        (s) => this.settlement.settled(s) && !entry.notifiedIds.has(s.id),
      );
      for (const d of newlyDone) entry.notifiedIds.add(d.id);

      const remaining = siblings.filter((s) => !this.settlement.settled(s));
      const lead = entry.room.agents.find(
        (a) => a.id === entry.room.leadAgentId,
      );

      if (remaining.length > 0) {
        if (newlyDone.length > 0 && lead) {
          const lastDone = newlyDone[newlyDone.length - 1];
          const doneCount = siblings.length - remaining.length;
          this.gateway.broadcast({
            id: randomUUID(),
            timestamp: new Date().toISOString(),
            roomId: entry.room.id,
            agentId: lead.id,
            provider: lead.provider,
            taskId: parentTaskId,
            status: 'delegating',
            bubbleText: `已收到${lastDone.agentName}汇报 (${doneCount}/${siblings.length})，等待其余 ${remaining.length} 人…`,
          });
        }
        continue;
      }

      // All N/N delegated children under parentTaskId have settled (terminal and reviewed)
      this.pending.delete(parentTaskId);
      if (siblings.every((s) => this.delivered.has(s.id)) || !lead) continue;

      this.wakeLeadWithConsolidatedResults(
        entry.room,
        lead,
        siblings,
        parentTask,
      );
    }
  }

  wakeLeadWithConsolidatedResults(
    room: RoomConfig,
    lead: AgentProfile,
    completedSiblings: TaskRecord[],
    parentTask?: TaskRecord,
  ): void {
    const key = parentTask?.id ?? completedSiblings[0]?.id;
    if (!key || this.waking.has(key) || completedSiblings.every((s) => this.isDelivered(s.id))) return;
    this.waking.add(key);
    const entries: LeadRollupEntry[] = completedSiblings.map((original) => ({
      original,
      latest: this.settlement.latest(original),
    }));
    const callbackPrompt = buildLeadWakeupPrompt({ entries, parentTask });

    const resumeSessionId =
      parentTask?.sessionId ??
      this.stateStore.getAgentSession(room.id, lead.id)?.sessionId;

    void this.dispatchLeadWake(room, lead, {
      prompt: callbackPrompt,
      parentTaskId: parentTask?.id ?? completedSiblings[0]?.id,
      sessionId: resumeSessionId,
    }).then(() => {
      // The router emits its own queued/running event. A synthetic event with
      // the old parent ID here could make Stop target the wrong task.
      this.markDelivered(completedSiblings.map((s) => s.id));
    }, (err: unknown) => {
      this.gateway.broadcast({
        id: randomUUID(), timestamp: new Date().toISOString(),
        roomId: room.id, agentId: lead.id, provider: lead.provider,
        taskId: parentTask?.id, status: 'error',
        bubbleText: '团队回执已收齐，主管汇总启动失败，请重新请求汇总',
        detail: err instanceof Error ? err.message : String(err),
      });
    }).finally(() => this.waking.delete(key));
  }
}
