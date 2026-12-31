import { useState } from "react";
import type { GoalListItem, RoomConfig } from "@agent-office/shared";
import {
  ChevronDown,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDashed,
} from "lucide-react";
import "../styles/goalThreads.css";

interface Props {
  room: RoomConfig;
  rows: Array<{ goal: GoalListItem; state: string }>;
  active?: string;
  search: boolean;
  unread: ReadonlySet<string>;
  onOpen: (goal: GoalListItem) => void;
}

const INITIAL_COUNT = 5;

/** A collapsed list always keeps the open goal in view, even when it is several pages back. */
export function GoalRows({
  room,
  rows,
  active,
  search,
  unread,
  onOpen,
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const open = expanded || search;
  const first = rows.slice(0, INITIAL_COUNT);
  const current = rows.find((item) => item.goal.id === active);
  if (current && !first.includes(current)) first[first.length - 1] = current;
  return (
    <section className="sb-goals" aria-label="目标列表">
      {(open ? rows : first).map(({ goal, state }) => {
        const Status =
          state === "进行中"
            ? CircleDashed
            : state === "已完成"
              ? CircleCheck
              : state === "已取消"
                ? Circle
                : CircleAlert;
        const isUnread = unread.has(goal.id);
        const label = [
          room.name,
          goal.agentName,
          state,
          goal.prompt,
          isUnread && "有新完成的任务",
        ]
          .filter(Boolean)
          .join(" · ");
        const specialist = room.leadAgentId !== goal.agentId;
        return (
          <button
            key={goal.id}
            type="button"
            className="sb-recent-row"
            data-nav="goal"
            data-state={state}
            aria-current={active === goal.id ? "page" : undefined}
            title={label}
            aria-label={label}
            onClick={() => onOpen(goal)}
          >
            <Status aria-hidden="true" size={14} />
            <span>{goal.prompt}</span>
            {isUnread && <i aria-hidden="true" className="sb-unread" />}
            {specialist && <small>@{goal.agentName}</small>}
            {goal.turnCount > 1 && (
              <small
                className="sb-turn-count"
                title={`${goal.turnCount} 轮对话`}
              >
                {goal.turnCount} 轮
              </small>
            )}
          </button>
        );
      })}
      {!search && rows.length > INITIAL_COUNT && (
        <button
          type="button"
          data-nav="more"
          className="goal-more"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronDown size={13} aria-hidden="true" />
          {expanded ? "收起目标" : `更多目标（${rows.length - INITIAL_COUNT}）`}
        </button>
      )}
    </section>
  );
}
