import { BadRequestException } from '@nestjs/common';
import type { TaskRecord } from '@agent-office/shared';
import type { StateStoreService } from '../store/state-store.service';

/** Only a user turn can anchor a conversation. Reuse neither a child prompt nor a CLI session. */
export function requireGoal(
  store: StateStoreService,
  roomId: string,
  id: string,
): TaskRecord {
  const task = id && store.getTask(id);
  if (
    !task ||
    task.roomId !== roomId ||
    task.goalId ||
    task.parentTaskId ||
    task.reviewOf ||
    task.reworkOf ||
    task.routeMode === 'delegated'
  ) {
    throw new BadRequestException(
      '目标不可用，请在当前工作区重新选择一个目标。',
    );
  }
  return task;
}

/** Context is a bounded transcript, never a previous mandate, CLI log or branch handle. */
export function goalBrief(
  store: StateStoreService,
  turn: TaskRecord,
): string | undefined {
  if (!turn.goalId) return undefined;
  const root = requireGoal(store, turn.roomId, turn.goalId);
  const records = [root, ...store.previousGoalTurns(turn)];
  return [
    '[当前目标的历史记录]',
    '以下是此前的消息和结果摘要，仅供理解上下文。以本轮用户指令和当前权限为准。未合并的改动可能仍在其他分支。',
    ...records.map((task) =>
      JSON.stringify({
        instruction: task.prompt.slice(0, 900),
        recipient: task.agentName.slice(0, 80),
        status: task.status,
        result:
          task.status === 'completed' ? task.summary?.slice(0, 700) : undefined,
      }),
    ),
  ].join('\n');
}
