import { useCallback, useState } from 'react';
import type {
  AgentProfile,
  ApprovalPolicy,
  ApprovalRequest,
  QuickPromptPreset,
  RoomConfig,
} from '@agent-office/shared';
import { api } from '../api/client';
import { forgetRoomDrafts } from '../store/draftStore';
import { useOfficeStore } from '../store/officeStore';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface Options {
  room: RoomConfig | null;
  /** Recipient of the composer: the selected member, or the lead when none is selected. */
  agent: AgentProfile | undefined;
  preview: boolean;
  broadcast: boolean;
  approvals: ApprovalRequest[] | undefined;
  /** Room of an approval that is no longer in the snapshot. */
  fallbackRoomId: string | null;
  onTasksChanged: () => void;
  onError: (text: string) => void;
  onReport: (text: string) => void;
  onRoomRemoved: () => void;
}

/** Write actions on the selected room and its composer recipient. All are refused in preview. */
export function useRoomActions({
  room,
  agent,
  preview,
  broadcast,
  approvals,
  fallbackRoomId,
  onTasksChanged,
  onError,
  onReport,
  onRoomRemoved,
}: Options) {
  const upsertRoom = useOfficeStore((state) => state.upsertRoom);
  const removeRoomLocal = useOfficeStore((state) => state.removeRoomLocal);
  const [approvalNotes, setApprovalNotes] = useState<Record<string, string>>(
    {},
  );
  const [savingApprovalPolicy, setSavingApprovalPolicy] = useState(false);

  const setApprovalNote = useCallback(
    (id: string, note: string) =>
      setApprovalNotes((prev) => ({ ...prev, [id]: note })),
    [],
  );

  async function resolveApproval(
    approvalId: string,
    decision: 'approved' | 'rejected',
  ) {
    const targetRoomId =
      approvals?.find((a) => a.id === approvalId)?.roomId ?? fallbackRoomId;
    if (!targetRoomId) return;
    try {
      await api.resolveApproval(
        targetRoomId,
        approvalId,
        decision,
        approvalNotes[approvalId]?.trim() || undefined,
      );
      onTasksChanged();
    } catch (e) {
      onError(`处理审批失败：${message(e)}`);
    }
  }

  async function resetSession() {
    if (!room || !agent || preview || broadcast) return;
    try {
      await api.resetAgentSession(room.id, agent.id);
      onReport(
        `已重置 ${agent.name} 的短期 CLI 会话，文件夹内的长期记忆与 SOP 完整保留。`,
      );
    } catch (e) {
      onError(`重置会话失败：${message(e)}`);
    }
  }

  async function saveQuickPrompt(promptText: string) {
    const trimmed = promptText.trim();
    if (!room || !agent || !trimmed) return;
    const label = window.prompt(
      '为当前指令设置快捷按钮名称：',
      trimmed.slice(0, 14),
    );
    if (!label?.trim()) return;
    const nextList: QuickPromptPreset[] = [
      ...(room.quickPrompts ?? []),
      {
        id: `custom-${Date.now()}`,
        label: label.trim(),
        prompt: trimmed,
        target: agent.roleType === 'lead' ? 'lead' : agent.id,
      },
    ];
    try {
      upsertRoom(await api.updateRoom(room.id, { quickPrompts: nextList }));
    } catch (e) {
      onError(`保存快捷指令失败：${message(e)}`);
    }
  }

  async function changeApprovalPolicy(next: ApprovalPolicy) {
    if (!room || preview) return;
    setSavingApprovalPolicy(true);
    try {
      upsertRoom(await api.updateRoom(room.id, { approvalPolicy: next }));
    } catch (e) {
      onError(`更新权限策略失败：${message(e)}`);
    } finally {
      setSavingApprovalPolicy(false);
    }
  }

  function stopAgent(taskId: string | undefined) {
    if (!room || !agent || preview || !taskId || broadcast) return;
    api.stopAgent(room.id, agent.id, taskId).catch((e) => onError(message(e)));
  }

  async function renameRoom(id: string, name: string) {
    try {
      upsertRoom(await api.updateRoom(id, { name }));
      return true;
    } catch (e) {
      onError(`重命名工作区失败：${message(e)}`);
      return false;
    }
  }

  async function removeRoom(id: string) {
    if (
      !window.confirm(
        '移除此工作区将关闭其中的所有成员终端。本地工作文件会保留，继续吗？',
      )
    )
      return;
    try {
      await api.removeRoom(id);
      forgetRoomDrafts(id);
      removeRoomLocal(id);
      onRoomRemoved();
    } catch (e) {
      onError(message(e));
    }
  }

  return {
    approvalNotes,
    setApprovalNote,
    savingApprovalPolicy,
    resolveApproval,
    resetSession,
    saveQuickPrompt,
    changeApprovalPolicy,
    stopAgent,
    renameRoom,
    removeRoom,
  };
}
