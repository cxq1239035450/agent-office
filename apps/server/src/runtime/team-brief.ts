import type { TaskRecord } from '@agent-office/shared';

const STATUS_LABELS: Record<TaskRecord['status'], string> = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '待确认',
  completed: '已完成',
  failed: '失败',
  stalled: '已卡住',
  cancelled: '已取消',
};

const REVIEW_LABELS: Record<string, string> = {
  pending: '待复查',
  reviewing: '复查中',
  passed: '复查通过',
  changes_requested: '需修改',
  blocked: '复查受阻',
  stale: '复查已失效',
  reworking: '返工中',
  superseded: '已被返工版本替代',
};

const GOAL_MAX = 1_500;
const SIBLING_MAX = 8;
const UPSTREAM_REPORT_MAX = 2_500;
const BRIEF_MAX = 9_000;
/** Longest report stored on a task and handed to the lead. */
export const REPORT_MAX = 3_000;
/** Shorter final messages are already fully covered by the inline summary. */
const SUMMARY_COVERS = 600;

/** Final section every delegated or rework run is asked to end with. */
export const DELIVERY_REPORT_FORMAT = [
  '[交付要求]',
  '完成后在最终回复末尾单独输出下面这一段。主管和依赖你的同事只会看到这一段，请写清楚：',
  '[交付报告]',
  '结论：完成 / 部分完成 / 受阻，一句话说明',
  '改动：涉及的文件和要点；没有改动写“无”',
  '验证：实际运行的命令或检查及结果；没有验证的写明原因',
  '遗留问题：待决定事项、风险或需要其他岗位配合的内容；没有写“无”',
].join('\n');

const REPORT_MARKER =
  /(?:^|\n)[ \t]*(?:#{1,4}[ \t]*)?(?:\*\*)?[[【]?交付报告[\]】]?(?:\*\*)?[ \t]*[:：]?[ \t]*(?=\n|$)/g;

function clip(text: string | undefined, max: number): string {
  const clean = (text ?? '').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function oneLine(text: string | undefined, max: number): string {
  return clip((text ?? '').replace(/\s+/g, ' '), max);
}

/**
 * Picks the agent's final answer from CLI output. Codex `agent_message` items win over generic
 * frames, and error/reasoning frames never count, so a late reconnect notice cannot replace it.
 */
export function extractFinalMessage(rawOutput: string): string {
  let preferred: string | undefined;
  let fallback: string | undefined;
  const plainLines: string[] = [];
  for (const line of rawOutput.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      let obj: Record<string, unknown> | undefined;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        obj = undefined;
      }
      if (obj) {
        const item =
          obj.item && typeof obj.item === 'object'
            ? (obj.item as Record<string, unknown>)
            : undefined;
        const type = String(obj.type ?? '');
        if (
          item?.type === 'agent_message' &&
          typeof item.text === 'string' &&
          item.text.trim()
        ) {
          preferred = item.text.trim();
          continue;
        }
        if (
          type === 'error' ||
          type === 'turn.failed' ||
          item?.type === 'reasoning'
        )
          continue;
        const candidate =
          (typeof obj.text === 'string' && obj.text) ||
          (typeof obj.content === 'string' && obj.content) ||
          (typeof obj.message === 'string' && obj.message) ||
          (typeof obj.result === 'string' && obj.result) ||
          (typeof item?.text === 'string' && item.text);
        if (candidate && candidate.trim()) fallback = candidate.trim();
        continue;
      }
    }
    plainLines.push(trimmed);
  }
  return preferred ?? fallback ?? plainLines.slice(-15).join('\n');
}

/** Returns the last `[交付报告]` section of a message, or undefined when the agent omitted it. */
export function extractDeliveryReport(message: string): string | undefined {
  let start = -1;
  for (const match of message.matchAll(REPORT_MARKER)) start = match.index;
  if (start < 0) return undefined;
  const block = message.slice(start).trim();
  return block.replace(REPORT_MARKER, '').trim() ? block : undefined;
}

/**
 * Report stored on the task: the delivery-report section, or the whole final message when it is
 * longer than the inline summary can show. Undefined when the summary already says everything.
 */
export function buildStoredReport(
  finalMessage: string,
  changes?: string,
): string | undefined {
  const message = finalMessage.trim();
  const block =
    extractDeliveryReport(message) ??
    (message.length > SUMMARY_COVERS ? message : undefined);
  if (!block) return undefined;
  const body =
    block.length <= REPORT_MAX
      ? block
      : `${block.slice(0, REPORT_MAX - 20)}\n…(完整内容见任务日志)`;
  return changes ? `${body}\n[${changes}]` : body;
}

function describeUpstream(task: TaskRecord): string {
  const review = task.review
    ? ` · ${REVIEW_LABELS[task.review.status] ?? task.review.status}`
    : '';
  const lines = [
    `### ${task.agentName}（任务 ${task.id}）· ${STATUS_LABELS[task.status]}${review}`,
    clip(task.report ?? task.summary ?? '(没有输出)', UPSTREAM_REPORT_MAX),
  ];
  if (task.worktreePath && !task.mergedAt)
    lines.push(
      `上游改动在工作树 ${task.worktreePath}，尚未合并到你的工作目录。需要时只读参考，不要修改那里的文件。`,
    );
  return lines.join('\n');
}

/**
 * Context for a delegated run: the user goal, what teammates are doing in the same batch and the
 * results of the tasks this one depends on, followed by the delivery-report format.
 */
export function buildTeamBrief(input: {
  goal?: string;
  siblings: TaskRecord[];
  upstream: TaskRecord[];
}): string {
  const sections: string[] = ['[团队协作简报]'];
  if (input.goal?.trim())
    sections.push(
      `用户目标（主管收到的原始需求，只用于理解背景，你的职责以 [Task] 为准）：\n${clip(input.goal, GOAL_MAX)}`,
    );
  if (input.siblings.length) {
    const shown = input.siblings.slice(0, SIBLING_MAX).map((t) => {
      const result =
        t.status === 'completed' && (t.report || t.summary)
          ? ` → ${oneLine(t.report ?? t.summary, 160)}`
          : '';
      return `- ${t.agentName} · ${STATUS_LABELS[t.status]} · ${oneLine(t.prompt, 120)}${result}`;
    });
    if (input.siblings.length > SIBLING_MAX)
      shown.push(`- 另有 ${input.siblings.length - SIBLING_MAX} 项`);
    sections.push(
      `同批协作任务（各自独立执行。避免改动同一处，不要替别人完成）：\n${shown.join('\n')}`,
    );
  }
  if (input.upstream.length)
    sections.push(
      `上游交付（本任务依赖它们，请基于这些结果继续）：\n${input.upstream.map(describeUpstream).join('\n\n')}`,
    );
  const brief = sections.length > 1 ? sections.join('\n\n') : '';
  const bounded =
    brief.length > BRIEF_MAX ? `${brief.slice(0, BRIEF_MAX - 1)}…` : brief;
  return bounded
    ? `${bounded}\n\n${DELIVERY_REPORT_FORMAT}`
    : DELIVERY_REPORT_FORMAT;
}
