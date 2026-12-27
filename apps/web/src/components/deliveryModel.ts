import type {
  DeliveryAssignment,
  DeliverySummary,
  QualityCheck,
  TaskReview,
} from '@agent-office/shared';
import {
  modeLabel,
  stepLabel,
  ticketState,
  receiptTotal,
} from './collaborationPresentation';
import { TASK_LABELS } from './roleOverview';

const REVIEW: Record<TaskReview['status'], string> = {
  pending: '等待复查',
  reviewing: '复查中',
  passed: '复查通过',
  changes_requested: '需要修改',
  blocked: '复查受阻',
  stale: '版本已变化',
  reworking: '返工中',
  superseded: '缺少返工记录',
};

export function deliveryMode(item: DeliverySummary) {
  if (item.collaboration) return modeLabel(item.collaboration);
  if (item.hive) return '蜂巢协作';
  if (item.delegated) return '团队协作';
  if (item.routeMode === 'pass_through') return '成员直通';
  return item.routeMode === 'delegated' ? '专员任务' : '主管任务';
}

export function deliveryState(item: DeliveryAssignment) {
  if (
    item.status === 'completed' &&
    item.review &&
    item.review.status !== 'passed'
  ) {
    return {
      text: REVIEW[item.review.status],
      tone:
        !item.settled && item.review.status !== 'superseded'
          ? 'busy'
          : 'warning',
    };
  }
  const text =
    item.status === 'completed'
      ? item.mergedAt
        ? '已合并'
        : item.review?.status === 'passed'
          ? '复查通过'
          : '已完成'
      : TASK_LABELS[item.status];
  const tone =
    item.status === 'completed'
      ? 'success'
      : item.status === 'failed' || item.status === 'stalled'
        ? 'danger'
        : item.status === 'waiting_approval'
          ? 'warning'
          : item.status === 'running'
            ? 'busy'
            : 'muted';
  return { text, tone };
}

function checkText(check: QualityCheck) {
  const status = check.inconclusive
    ? '无法确认'
    : check.status === 'passed'
      ? '通过'
      : check.status === 'failed'
        ? '失败'
        : '已跳过';
  return [check.name, status, check.evidence].filter(Boolean).join(' · ');
}

/** The clipboard and the sheet always use the same provenance labels. */
export function deliveryEvidence(item: DeliveryAssignment) {
  const { review, reported } = item;
  const fields: { label: string; lines: string[]; fileList?: boolean }[] = [];
  const add = (label: string, value?: string) => {
    if (value?.trim()) fields.push({ label, lines: [value] });
  };
  add('执行问题', item.error);
  add('交付结论', reported.conclusion);
  if (item.files.length) {
    fields.push({
      label: '变更文件',
      lines: item.files.map((file) => file.path),
      fileList: true,
    });
  }
  add('自述改动', reported.changes);
  add('专员自述', reported.verification);
  if (item.checks.length)
    fields.push({ label: '自动检查', lines: item.checks.map(checkText) });
  fields.push({
    label: '独立复查',
    lines: review
      ? [
          [
            review.reviewerName,
            REVIEW[review.status],
            review.round > 0 ? `第 ${review.round} 轮` : '',
          ]
            .filter(Boolean)
            .join(' · '),
          ...review.evidence,
          ...review.issues.map((issue) => '待处理 · ' + issue),
        ]
      : ['暂无复查记录。'],
  });
  add('遗留问题', reported.risks);
  return fields;
}

export function copyDeliveryText(data: DeliverySummary) {
  const lines = [
    data.goal,
    `${data.agentName} · ${deliveryMode(data)} · ${data.settled}/${receiptTotal(data.collaboration, data.status, data.total)} 已回执`,
  ];
  if (data.collaboration) {
    const trace = data.collaboration;
    if (trace.requestedMode === 'auto') lines.push(trace.reason);
    if (trace.decision) lines.push(trace.decision);
    for (const row of trace.board ?? [])
      lines.push(
        [
          row.id + '. ' + row.title,
          row.memberName ?? row.memberId,
          row.source,
          ticketState[row.status],
        ]
          .filter(Boolean)
          .join(' · '),
      );
  }
  if (data.summary) lines.push(data.summary);
  for (const item of data.assignments) {
    lines.push(
      '',
      `${item.agentName} · ${item.step && !item.goal.startsWith(stepLabel(item.step)) ? stepLabel(item.step) + ' · ' : ''}${deliveryState(item).text} · ${item.goal}`,
    );
    if (item.dependencies.length)
      lines.push('依赖 ' + item.dependencies.join('、'));
    for (const field of deliveryEvidence(item)) {
      lines.push(field.label + '  ' + field.lines.join('\n  '));
      if (field.fileList && item.fileCount > item.files.length)
        lines.push(`另有 ${item.fileCount - item.files.length} 个文件`);
    }
  }
  if (data.total > data.assignments.length)
    lines.push(`仅显示前 ${data.assignments.length} 项`);
  return lines.join('\n');
}
