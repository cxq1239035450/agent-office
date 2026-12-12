import { useState } from "react";
import type {
  FileContentPreview,
  RoomConfig,
  TaskRecord,
  WorktreeDiffResult,
} from "@agent-office/shared";
import { api } from "../api/client";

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

  async function openFilePreview(filePath: string) {
    if (!room) return;
    setFileModal({ path: filePath, preview: null, loading: true });
    try {
      const data = await api.readFileContent(room.id, filePath);
      setFileModal({ path: filePath, preview: data, loading: false });
    } catch (e) {
      setFileModal({
        path: filePath,
        preview: null,
        loading: false,
        error: message(e),
      });
    }
  }

  async function inspectDiff(taskId: string) {
    if (!room) return;
    const taskObj = tasks.find((t) => t.id === taskId);
    setDiffModal({
      taskId,
      diff: null,
      loading: true,
      merged: Boolean(taskObj?.mergedAt),
    });
    try {
      const diff = await api.getTaskWorktreeDiff(room.id, taskId);
      setDiffModal({
        taskId,
        diff,
        loading: false,
        merged: Boolean(taskObj?.mergedAt),
      });
    } catch (e) {
      setDiffModal({
        taskId,
        diff: null,
        loading: false,
        error: message(e),
      });
    }
  }

  async function mergeWorktree(taskId: string) {
    if (!room) return;
    try {
      const res = await api.mergeTaskWorktree(room.id, taskId);
      if (!res.merged && res.conflicts?.length) {
        setDiffModal((prev) => prev?.taskId === taskId ? { ...prev, error: res.message } : prev);
        onError(res.message);
        return;
      }
      setDiffModal((prev) => prev?.taskId === taskId
        ? { ...prev, merged: res.merged, error: res.merged ? undefined : res.message }
        : prev);
      onReport(`${res.message}\n${res.appliedFiles.slice(0, 8).join("\n")}`);
    } catch (e) {
      const error = `合并失败：${message(e)}`;
      setDiffModal((prev) => prev?.taskId === taskId ? { ...prev, error } : prev);
      onError(error);
    } finally {
      onTasksChanged();
    }
  }

  async function rollbackMerge(taskId: string) {
    if (!room) return;
    try {
      const res = await api.rollbackTaskWorktree(room.id, taskId);
      onTasksChanged();
      if (!res.rolledBack) {
        onError(res.message);
        return;
      }
      onReport(`${res.message}\n${res.restoredFiles.slice(0, 8).join("\n")}`);
    } catch (e) {
      onError(`撤销合并失败：${message(e)}`);
    }
  }

  return {
    fileModal,
    diffModal,
    closeFileModal: () => setFileModal(null),
    closeDiffModal: () => setDiffModal(null),
    openFilePreview,
    inspectDiff,
    mergeWorktree,
    rollbackMerge,
  };
}
