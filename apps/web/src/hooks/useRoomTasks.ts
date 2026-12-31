import { useMemo } from 'react';
import type { ApprovalRequest, TaskRecord } from '@agent-office/shared';
import { isActiveTask } from '../components/agentFeedbackModel';
import { previewSidebarTasks } from '../game/preview';

const NO_TASKS: TaskRecord[] = [];
const NO_APPROVALS: ApprovalRequest[] = [];

interface Options {
  tasks: TaskRecord[];
  approvals: ApprovalRequest[] | undefined;
  roomId: string | null;
  leadAgentId: string | undefined;
  preview: boolean;
}

/** Task and approval lists for the selected room, derived once for every panel that shows them. */
export function useRoomTasks({
  tasks,
  approvals,
  roomId,
  leadAgentId,
  preview,
}: Options) {
  const pendingApprovals = useMemo(
    () =>
      preview
        ? NO_APPROVALS
        : (approvals ?? []).filter((approval) => approval.roomId === roomId),
    [approvals, roomId, preview],
  );
  const allPendingApprovals = useMemo(
    () => (preview ? NO_APPROVALS : (approvals ?? NO_APPROVALS)),
    [approvals, preview],
  );
  // Keep the same demo records in search, the live seat map and the sidebar until preview ends.
  const previewTasks = useMemo(
    () => (preview ? previewSidebarTasks() : NO_TASKS),
    [preview],
  );
  const sidebarTasks = preview ? previewTasks : tasks;
  const visibleTasks = useMemo(
    () =>
      sidebarTasks
        .filter((t) => t.roomId === roomId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [sidebarTasks, roomId],
  );
  // Scene and dock represent people, not queue entries. Preserve FIFO for a queue without a runner.
  const activeRoomTasks = useMemo(() => {
    const current = new Map<string, TaskRecord>();
    for (const task of visibleTasks) {
      if (!isActiveTask(task)) continue;
      const previous = current.get(task.agentId);
      if (!previous || previous.status === 'queued')
        current.set(task.agentId, task);
    }
    return [...current.values()];
  }, [visibleTasks]);
  const activeWorkerTasks = useMemo(
    () =>
      leadAgentId
        ? activeRoomTasks.filter((t) => t.agentId !== leadAgentId)
        : NO_TASKS,
    [activeRoomTasks, leadAgentId],
  );
  const sampleApproval = preview
    ? activeRoomTasks.find((task) => task.status === 'waiting_approval')
    : undefined;

  return {
    pendingApprovals,
    allPendingApprovals,
    sidebarTasks,
    visibleTasks,
    activeRoomTasks,
    activeWorkerTasks,
    sampleApproval,
  };
}
