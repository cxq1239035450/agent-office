import { useRef, useState } from 'react';
import {
  COLLABORATION_LIMIT,
  collaborationWorkers,
  type AgentProfile,
  type CollaborationOptions,
  type RoomConfig,
} from '@agent-office/shared';
import { api } from '../api/client';
import { modeLabel } from '../components/collaborationPresentation';
import { clearDraftWhenAccepted } from '../store/draftStore';
import type { useCollaborationOptions } from '../store/uiPrefs';
import { useEventCallback } from './useEventCallback';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const EVERYONE = 'all';

/** Every specialist works on the goal in parallel and the lead reports once. */
export function everyoneOptions(room: RoomConfig): CollaborationOptions {
  return {
    mode: 'hive',
    memberIds: collaborationWorkers(room)
      .slice(0, COLLABORATION_LIMIT)
      .map((a) => a.id),
  };
}

/**
 * Who a message goes to. `everyone` is sent to the lead with all specialists as the team, and
 * needs at least two of them. A stale selection must never silently redirect a private message.
 */
export function resolveRecipient(
  room: RoomConfig,
  threadAgent: AgentProfile,
  recipient: string | undefined,
) {
  const lead = room.agents.find((a) => a.id === room.leadAgentId);
  const everyone = recipient === EVERYONE;
  if (everyone && (!lead || collaborationWorkers(room).length < 2))
    throw new Error('全员协作至少需要两位专员，请重新选择收件人。');
  const receiver = everyone
    ? lead
    : recipient === undefined
      ? threadAgent
      : room.agents.find((a) => a.id === recipient);
  if (!receiver) throw new Error('原收件人已离开工作区，请重新选择收件人。');
  return { receiver, everyone, direct: receiver.id !== lead?.id };
}

interface Options {
  /** Identifies the current recipient; receipts and progress are kept per recipient. */
  runKey: string;
  preview: boolean;
  canSubmit: boolean;
  broadcast: boolean;
  /**
   * Who the composer sends to inside the open thread: a member id, or `all` for every
   * specialist at once. Absent means the member whose thread is open.
   */
  recipient?: string;
  /** null starts a fresh goal, undefined keeps the ordinary member conversation. */
  goalId?: string | null;
  /** The workbench shows the new turn itself; other views need the receipt opened. */
  revealReceipt: boolean;
  room: RoomConfig | null;
  agent: AgentProfile | undefined;
  collaboration: ReturnType<typeof useCollaborationOptions>;
  onDispatched: () => void;
}

/**
 * Sends an instruction to the current recipient and keeps the receipt, the in-flight flag and the
 * last accepted task for each recipient, so a late response never lands on another member.
 */
export function useDispatchRuns({
  runKey,
  preview,
  canSubmit,
  broadcast,
  recipient,
  goalId,
  revealReceipt,
  room,
  agent,
  collaboration,
  onDispatched,
}: Options) {
  const inFlight = useRef(new Set<string>());
  const [runs, setRuns] = useState<Record<string, boolean>>({});
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [lastDispatch, setLastDispatch] = useState<{
    key: string;
    taskId: string;
  }>();
  const [showOutput, setShowOutput] = useState(false);

  /** A late action result belongs to its original recipient. */
  const report = useEventCallback((text: string, key: string) => {
    if (!key || key === 'preview') return;
    setOutputs((v) => ({ ...v, [key]: text }));
    if (key === runKey) setShowOutput(true);
  });

  const revealFailure = useEventCallback((key: string) => {
    if (!preview && key === runKey) setShowOutput(true);
  });

  /**
   * `to` overrides the chosen recipient for one message, for example after an `@name` prefix.
   * `draft` is the composer text the message came from when the prefix was removed.
   */
  const submit = useEventCallback(
    async (text: string, to?: string, draft?: string) => {
      if (
        preview ||
        !text ||
        !runKey ||
        !canSubmit ||
        inFlight.current.has(runKey)
      )
        return;
      const key = runKey;
      const accept = clearDraftWhenAccepted(key, draft ?? text);
      inFlight.current.add(key);
      setRuns((v) => ({ ...v, [key]: true }));
      setShowOutput(revealReceipt);
      setOutputs((v) => ({ ...v, [key]: '正在提交任务…' }));
      try {
        if (broadcast) {
          const res = await api.broadcastToAllLeads({ prompt: text });
          if (res.dispatchedCount > 0) accept();
          const lines = res.results.map((r) =>
            r.ok
              ? `• ${r.roomName}（${r.leadName}）→ 任务 ${r.task.id}`
              : `• ${r.roomName} → 失败：${r.error}`,
          );
          setOutputs((v) => ({
            ...v,
            [key]: `已向大楼 ${res.dispatchedCount}/${res.totalRooms} 位楼层主管同步派发：\n${lines.join('\n')}`,
          }));
        } else if (room && agent) {
          const { receiver, direct, everyone } = resolveRecipient(
            room,
            agent,
            to ?? recipient,
          );
          const { task, queue } = await api.dispatchTask(room.id, receiver.id, {
            prompt: text,
            ...(goalId === null ? { newGoal: true } : { goalId }),
            routeMode: direct ? 'pass_through' : 'router',
            ...(!direct
              ? {
                  collaboration: everyone
                    ? everyoneOptions(room)
                    : collaboration,
                }
              : {}),
            isolateWorktree: direct,
            async: true,
          });
          accept();
          setLastDispatch({ key, taskId: task.id });
          const receipt = [
            task.collaboration
              ? `${modeLabel(task.collaboration)} · ${task.collaboration.memberIds.map((id) => room.agents.find((a) => a.id === id)?.name ?? id).join(task.collaboration.mode === 'pipeline' ? ' → ' : '、')}`
              : `已发送给 ${receiver.name}`,
            `任务: ${task.id}`,
            queue?.message,
            task.worktreeBranch && `分支: ${task.worktreeBranch}`,
          ]
            .filter(Boolean)
            .join('\n');
          setOutputs((v) => ({ ...v, [key]: receipt }));
          onDispatched();
          return goalId === null ? task : undefined;
        }
        onDispatched();
      } catch (e) {
        setOutputs((v) => ({
          ...v,
          [key]: `${broadcast ? '群发' : '派发'}失败：${message(e)}`,
        }));
        revealFailure(key);
      } finally {
        inFlight.current.delete(key);
        setRuns((v) => ({ ...v, [key]: false }));
      }
    },
  );

  return {
    dispatching: !preview && Boolean(runs[runKey]),
    output: preview ? undefined : outputs[runKey],
    submittedTaskId:
      lastDispatch?.key === runKey ? lastDispatch.taskId : undefined,
    showOutput,
    setShowOutput,
    report,
    submit,
  };
}
