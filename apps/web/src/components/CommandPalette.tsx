import { useEffect, useMemo, useRef, useState } from "react";
import type { RoomConfig, TaskRecord } from "@agent-office/shared";
import { Icon, type IconName } from "./Icon";
import { buildingFloors } from "../game/buildingModel";
import { taskGoal } from "./taskPresentation";
import "../styles/commandPalette.css";

export interface PaletteCommand {
  id: string;
  label: string;
  icon: IconName;
  keywords?: string;
  hint?: string;
  disabled?: boolean;
  run: () => void;
}

interface Props {
  open: boolean;
  onClose: () => void;
  rooms: RoomConfig[];
  tasks: TaskRecord[];
  commands: PaletteCommand[];
  onRoom: (roomId: string) => void;
  onAgent: (roomId: string, agentId: string) => void;
  onTask: (task: TaskRecord) => void;
}

interface Entry {
  key: string;
  group: string;
  icon: IconName;
  label: string;
  detail?: string;
  hint?: string;
  disabled?: boolean;
  run: () => void;
}

const normalize = (v: string) => v.trim().toLocaleLowerCase();
const GROUP_LIMIT = 8;

const TASK_STATUS: Record<string, string> = {
  queued: "排队中",
  running: "运行中",
  waiting_approval: "待审批",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  stalled: "已停滞",
  interrupted: "已中断",
};

/** Ctrl/⌘+K launcher: one list for commands, rooms, members and recent tasks. */
export function CommandPalette({
  open,
  onClose,
  rooms,
  tasks,
  commands,
  onRoom,
  onAgent,
  onTask,
}: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setQuery("");
      setActive(0);
      dialog.showModal();
    } else if (!open && dialog.open) dialog.close();
  }, [open]);

  const entries = useMemo(() => {
    if (!open) return [];
    const q = normalize(query);
    const match = (...parts: (string | undefined)[]) =>
      !q || normalize(parts.filter(Boolean).join("\n")).includes(q);
    const roomName = new Map(rooms.map((room) => [room.id, room.name]));
    const list: Entry[] = [];
    const push = (group: Entry[]) =>
      list.push(...(q ? group.slice(0, GROUP_LIMIT) : group));

    push(
      commands
        .filter((c) => match(c.label, c.keywords))
        .map((c) => ({
          key: `cmd:${c.id}`,
          group: "命令",
          icon: c.icon,
          label: c.label,
          hint: c.hint,
          disabled: c.disabled,
          run: c.run,
        })),
    );
    const floors = buildingFloors(rooms);
    push(
      floors
        .filter(({ room }) => match(room.name, room.folderPath))
        .map(({ room, floor }) => ({
          key: `room:${room.id}`,
          group: "工作区",
          icon: "folder" as const,
          label: room.name,
          detail: room.folderPath,
          hint: `${floor}F`,
          run: () => onRoom(room.id),
        })),
    );
    if (q) {
      push(
        floors.flatMap(({ room }) =>
          room.agents
            .filter((a) => match(a.name, a.title, a.provider))
            .map((agent) => ({
              key: `agent:${room.id}:${agent.id}`,
              group: "成员",
              icon: "message" as const,
              label: agent.name,
              detail: `${room.name} · ${agent.title}`,
              run: () => onAgent(room.id, agent.id),
            })),
        ),
      );
    }
    const tasksById = new Map(tasks.map((task) => [task.id, task]));
    push(
      [...tasks]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .filter((t) =>
          match(taskGoal(t, tasksById), t.prompt, t.agentName, t.summary),
        )
        .slice(0, q ? GROUP_LIMIT : 6)
        .map((task) => ({
          key: `task:${task.roomId}:${task.id}`,
          group: "最近任务",
          icon: "clock" as const,
          label: taskGoal(task, tasksById).replace(/\s+/g, " "),
          detail: `${roomName.get(task.roomId) ?? ""} · ${task.agentName}`,
          hint: TASK_STATUS[task.status] ?? task.status,
          run: () => onTask(task),
        })),
    );
    return list;
  }, [open, query, rooms, tasks, commands, onRoom, onAgent, onTask]);

  const enabled = entries.filter((e) => !e.disabled);
  const current = enabled[Math.min(active, enabled.length - 1)];

  useEffect(() => {
    if (!current) return;
    listRef.current
      ?.querySelector(`[data-key="${CSS.escape(current.key)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [current]);

  const runEntry = (entry: Entry | undefined) => {
    if (!entry || entry.disabled) return;
    onClose();
    entry.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!enabled.length) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      const index = current ? enabled.indexOf(current) : -1;
      setActive((index + step + enabled.length) % enabled.length);
    } else if (e.key === "Home" && enabled.length) {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End" && enabled.length) {
      e.preventDefault();
      setActive(enabled.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!e.repeat) runEntry(current);
    }
  };

  let lastGroup = "";
  return (
    <dialog
      ref={dialogRef}
      className="command-palette"
      aria-label="命令面板"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {open && (
        <div className="cp-panel">
          <label className="cp-search">
            <Icon name="search" size={16} />
            <input
              autoFocus
              role="combobox"
              aria-expanded="true"
              aria-controls="cp-list"
              aria-activedescendant={current ? `cp-${current.key}` : undefined}
              aria-label="搜索命令、工作区、成员或任务"
              placeholder="搜索命令、工作区、成员或任务"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
            />
            <kbd>Esc</kbd>
          </label>
          <ul id="cp-list" ref={listRef} role="listbox" aria-label="搜索结果">
            {entries.map((entry) => {
              const header = entry.group !== lastGroup ? entry.group : null;
              lastGroup = entry.group;
              return (
                <li key={entry.key} role="presentation">
                  {header && (
                    <div className="cp-group" role="presentation">
                      {header}
                    </div>
                  )}
                  <div
                    id={`cp-${entry.key}`}
                    data-key={entry.key}
                    role="option"
                    aria-selected={entry === current}
                    aria-disabled={entry.disabled || undefined}
                    className="cp-option"
                    onMouseMove={() => {
                      if (!entry.disabled && entry !== current)
                        setActive(enabled.indexOf(entry));
                    }}
                    onClick={() => runEntry(entry)}
                  >
                    <Icon name={entry.icon} size={15} />
                    <span className="cp-label">{entry.label}</span>
                    {entry.detail && (
                      <span className="cp-detail">{entry.detail}</span>
                    )}
                    {entry.hint && (
                      <span className="cp-hint">{entry.hint}</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {entries.length === 0 && <p className="cp-empty">没有匹配的结果</p>}
          <footer className="cp-footer">
            <span>
              <kbd>↑</kbd>
              <kbd>↓</kbd> 选择
            </span>
            <span>
              <kbd>Enter</kbd> 打开
            </span>
            <span>
              <kbd>Ctrl</kbd>
              <kbd>K</kbd> 随时唤起
            </span>
          </footer>
        </div>
      )}
    </dialog>
  );
}
