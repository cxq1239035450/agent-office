import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskRecord, WorktreeDiffResult } from "@agent-office/shared";
import { api } from "../api/client";
import { useEventCallback } from "./useEventCallback";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface DiffModalState {
  taskId: string;
  diff: WorktreeDiffResult | null;
  loading: boolean;
  merged?: boolean;
  error?: string;
}

interface Options {
  roomId: string | undefined;
  tasks: TaskRecord[];
  /** Called after any merge/rollback so task lists refetch. */
  onTasksChanged: () => void;
  /** Shows a receipt in the command dock. */
  onReport: (text: string) => void;
  onError: (text: string) => void;
}

/** Isolated-worktree actions shared by the task panel, files tab, task detail and diff modal. */
export function useWorktreeActions({
  roomId,
  tasks,
  onTasksChanged,
  onReport,
  onError,
}: Options) {
  const [diffModal, setDiffModal] = useState<DiffModalState | null>(null);
  const diffAbort = useRef<AbortController | null>(null);

  useEffect(() => () => diffAbort.current?.abort(), []);

  const inspectDiff = useEventCallback(async (taskId: string) => {
    if (!roomId) return;
    diffAbort.current?.abort();
    const controller = new AbortController();
    diffAbort.current = controller;
    const merged = Boolean(tasks.find((t) => t.id === taskId)?.mergedAt);
    setDiffModal({ taskId, diff: null, loading: true, merged });
    try {
      const diff = await api.getTaskWorktreeDiff(roomId, taskId, controller.signal);
      if (!controller.signal.aborted) {
        setDiffModal({ taskId, diff, loading: false, merged });
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      setDiffModal({ taskId, diff: null, loading: false, error: message(e) });
    }
  });

  const mergeWorktree = useEventCallback(async (taskId: string) => {
    if (!roomId) return;
    try {
      const res = await api.mergeTaskWorktree(roomId, taskId);
      onTasksChanged();
      if (!res.merged && res.conflicts?.length) {
        onError(res.message);
        return;
      }
      setDiffModal((prev) =>
        prev && prev.taskId === taskId ? { ...prev, merged: res.merged } : prev,
      );
      onReport(`${res.message}\n${res.appliedFiles.slice(0, 8).join("\n")}`);
    } catch (e) {
      onError(`合并失败：${message(e)}`);
    }
  });

  const rollbackMerge = useEventCallback(async (taskId: string) => {
    if (!roomId) return;
    try {
      const res = await api.rollbackTaskWorktree(roomId, taskId);
      onTasksChanged();
      if (!res.rolledBack) {
        onError(res.message);
        return;
      }
      onReport(`${res.message}\n${res.restoredFiles.slice(0, 8).join("\n")}`);
    } catch (e) {
      onError(`撤销合并失败：${message(e)}`);
    }
  });

  const closeDiff = useCallback(() => {
    diffAbort.current?.abort();
    setDiffModal(null);
  }, []);

  return { diffModal, inspectDiff, mergeWorktree, rollbackMerge, closeDiff };
}
