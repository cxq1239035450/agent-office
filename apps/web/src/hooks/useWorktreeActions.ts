import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  FileContentPreview,
  ReviewComment,
  RoomConfig,
  TaskRecord,
  WorktreeDiffResult,
} from '@agent-office/shared';
import { api, isAbortError } from '../api/client';
import { useEventCallback } from './useEventCallback';

export interface FileModalState {
  path: string;
  preview: FileContentPreview | null;
  loading: boolean;
  error?: string;
}

export interface DiffModalState {
  taskId: string;
  diff: WorktreeDiffResult | null;
  loading: boolean;
  merged?: boolean;
  error?: string;
}

interface Options {
  room: RoomConfig | null;
  tasks: TaskRecord[];
  /** 合并 / 回滚会改变 mergedAt，合并失败也可能让复查结果过期。 */
  onTasksChanged: () => void;
  onError: (message: string) => void;
  /** 把合并 / 回滚结果回显到当前沟通对象的指令栏输出区。 */
  onReport: (text: string) => void;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * 文件预览、隔离分支 Diff、合并与撤销合并的弹窗状态和动作。
 * 抽屉、任务详情与指令栏共享同一份弹窗，保证同一时间只展示一个 Diff。
 * Returned actions keep a stable identity so memoized panels do not re-render on every App render.
 */
export function useWorktreeActions({
  room,
  tasks,
  onTasksChanged,
  onError,
  onReport,
}: Options) {
  const [fileModal, setFileModal] = useState<FileModalState | null>(null);
  const [diffModal, setDiffModal] = useState<DiffModalState | null>(null);
  const fileAbort = useRef<AbortController | null>(null);
  const diffAbort = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      fileAbort.current?.abort();
      diffAbort.current?.abort();
    },
    [],
  );

  const openFilePreview = useEventCallback(async (filePath: string) => {
    if (!room) return;
    fileAbort.current?.abort();
    const controller = new AbortController();
    fileAbort.current = controller;
    setFileModal({ path: filePath, preview: null, loading: true });
    try {
      const data = await api.readFileContent(
        room.id,
        filePath,
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setFileModal({ path: filePath, preview: data, loading: false });
      }
    } catch (e) {
      if (controller.signal.aborted || isAbortError(e)) return;
      setFileModal({
        path: filePath,
        preview: null,
        loading: false,
        error: message(e),
      });
    }
  });

  const inspectDiff = useEventCallback(async (taskId: string) => {
    if (!room) return;
    diffAbort.current?.abort();
    const controller = new AbortController();
    diffAbort.current = controller;
    const merged = Boolean(tasks.find((t) => t.id === taskId)?.mergedAt);
    setDiffModal({ taskId, diff: null, loading: true, merged });
    try {
      const diff = await api.getTaskWorktreeDiff(
        room.id,
        taskId,
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setDiffModal({ taskId, diff, loading: false, merged });
      }
    } catch (e) {
      if (controller.signal.aborted || isAbortError(e)) return;
      setDiffModal({ taskId, diff: null, loading: false, error: message(e) });
    }
  });

  const reworkWithComments = useEventCallback(
    async (taskId: string, comments: ReviewComment[]) => {
      if (!room) return;
      const updated = await api.reworkTask(room.id, taskId, comments);
      onTasksChanged();
      onReport(
        `已把 ${comments.length} 条批注发回 ${updated.agentName} 返工。\n` +
          comments
            .map((note) =>
              `- ${note.path}${note.line ? ` 第 ${note.line} 行` : ""}：${note.text}`,
            )
            .join("\n"),
      );
    },
  );

  const mergeWorktree = useEventCallback(async (taskId: string) => {
    if (!room) return;
    try {
      const res = await api.mergeTaskWorktree(room.id, taskId);
      if (!res.merged && res.conflicts?.length) {
        setDiffModal((prev) =>
          prev?.taskId === taskId ? { ...prev, error: res.message } : prev,
        );
        onError(res.message);
        return;
      }
      setDiffModal((prev) =>
        prev?.taskId === taskId
          ? {
              ...prev,
              merged: res.merged,
              error: res.merged ? undefined : res.message,
            }
          : prev,
      );
      onReport(`${res.message}\n${res.appliedFiles.slice(0, 8).join('\n')}`);
    } catch (e) {
      const error = `合并失败：${message(e)}`;
      setDiffModal((prev) =>
        prev?.taskId === taskId ? { ...prev, error } : prev,
      );
      onError(error);
    } finally {
      onTasksChanged();
    }
  });

  const rollbackMerge = useEventCallback(async (taskId: string) => {
    if (!room) return;
    try {
      const res = await api.rollbackTaskWorktree(room.id, taskId);
      onTasksChanged();
      if (!res.rolledBack) {
        onError(res.message);
        return;
      }
      onReport(`${res.message}\n${res.restoredFiles.slice(0, 8).join('\n')}`);
    } catch (e) {
      onError(`撤销合并失败：${message(e)}`);
    }
  });

  const closeFileModal = useCallback(() => {
    fileAbort.current?.abort();
    setFileModal(null);
  }, []);

  const closeDiffModal = useCallback(() => {
    diffAbort.current?.abort();
    setDiffModal(null);
  }, []);

  return {
    fileModal,
    diffModal,
    closeFileModal,
    closeDiffModal,
    openFilePreview,
    inspectDiff,
    reworkWithComments,
    mergeWorktree,
    rollbackMerge,
  };
}
