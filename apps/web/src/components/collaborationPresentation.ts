import {
  MODE_LABELS,
  type CollaborationTicket,
  type CollaborationTrace,
  type CollaborationStep,
  type TaskStatus,
} from '@agent-office/shared';

export function modeLabel(trace: CollaborationTrace) {
  return (
    (trace.requestedMode === 'auto' ? '自动 · ' : '') + MODE_LABELS[trace.mode]
  );
}

export function stepLabel(step?: CollaborationStep) {
  if (!step) return '';
  switch (step.kind) {
    case 'stage':
      return `第 ${step.index} 步`;
    case 'discussion':
      return `第 ${step.round ?? 1} 轮`;
    case 'candidate':
    case 'proposal':
      return '候选 ' + String.fromCharCode(64 + step.index);
    case 'help':
      return '协助';
    case 'claim':
      return '认领';
    case 'assignment':
      return '分工 ' + step.index;
  }
}

export const ticketState: Record<CollaborationTicket['status'], string> = {
  open: '待处理',
  claimed: '已认领',
  running: '执行中',
  done: '已完成',
  blocked: '受阻',
  skipped: '已跳过',
};

export function receiptTotal(
  trace: CollaborationTrace | undefined,
  status: TaskStatus,
  actual: number,
) {
  if (!trace?.planned || status === 'completed') return actual;
  const accounted =
    trace.board?.filter((t) => t.status === 'skipped' || t.reused).length ?? 0;
  return Math.max(actual, trace.planned - accounted);
}
