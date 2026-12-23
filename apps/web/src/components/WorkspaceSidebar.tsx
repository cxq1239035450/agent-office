import { useState } from "react";
import type { RoomConfig } from "@agent-office/shared";
import { Icon, type IconName } from "./Icon";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./ui/tooltip";
import { Button } from "./ui/button";
import { Character } from "./Character";
import { RoomRecovery } from "./RoomRecovery";
import { buildingFloors } from "../game/buildingModel";
import { resolveSpriteKey } from "../game/pixelSprites";
import type { InspectorTab } from "./InspectorDrawer";
import "../styles/workspaceSidebar.css";

export interface WorkspaceSidebarProps {
  rooms: RoomConfig[];
  selectedRoom: RoomConfig | null;
  selectedAgentId?: string;
  terminalActive: boolean;
  preview: boolean;
  collapsed: boolean;
  onToggle: () => void;
  onRoom: (id: string) => void;
  onAgent: (id: string) => void;
  onInspect: (tab: InspectorTab) => void;
  onCreate: () => void;
}

const tools: [InspectorTab, IconName, string][] = [
  ["overview", "clock", "任务动态"],
  ["feedback", "message", "员工反馈"],
  ["workflows", "branch", "工作流"],
  ["files", "file", "文件与日志"],
];

const normalize = (v: string) =>
  v.trim().toLocaleLowerCase().replace(/\\/g, "/");

export function WorkspaceSidebar({
  rooms,
  selectedRoom,
  selectedAgentId,
  terminalActive,
  preview,
  collapsed,
  onToggle,
  onRoom,
  onAgent,
  onInspect,
  onCreate,
}: WorkspaceSidebarProps) {
  const [query, setQuery] = useState("");
  const q = normalize(query);
  const visible = buildingFloors(rooms).filter(({ room }) =>
    normalize(`${room.name}\n${room.folderPath}`).includes(q),
  );
  const members =
    selectedRoom?.agents.filter((a) =>
      normalize(`${a.name}\n${a.title}`).includes(q),
    ) ?? [];

  return (
    <nav className="studio-sidebar" aria-label="工作区导航">
      <TooltipProvider delayDuration={350}>
        <div className="sb-rail">
          <button
            type="button"
            aria-label="工作区列表"
            title="工作区列表"
            aria-pressed={!collapsed}
            onClick={onToggle}
          >
            <Icon name="layers" size={17} />
          </button>
          {tools.map(([tab, icon, label]) => (
            <Tooltip key={tab}>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={label}
                  disabled={!selectedRoom || (preview && tab !== "overview")}
                  onClick={() => onInspect(tab)}
                >
                  <Icon name={icon} size={17} />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="right" sideOffset={6}>
                {label}
              </TooltipContent>
            </Tooltip>
          ))}
          <div className="sb-rail-bottom">
            <button
              type="button"
              title="新建工作区"
              aria-label="新建工作区"
              onClick={onCreate}
              disabled={preview}
            >
              <Icon name="plus" size={17} />
            </button>
            {!preview && (
              <RoomRecovery
                collapsed
                selectedId={selectedRoom?.id}
                revision={rooms
                  .map((room) => room.id + ":" + room.updatedAt)
                  .join("|")}
              />
            )}
          </div>
        </div>
      </TooltipProvider>
      {!collapsed && (
        <div className="sb-content">
          <label className="sb-search">
            <Icon name="search" size={14} />
            <input
              type="search"
              aria-label="搜索成员或工作区"
              placeholder="搜索成员或工作区"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <div className="sb-scroll">
            {members.length > 0 && (
              <section aria-label="成员对话" className="sb-members">
                <h2>
                  成员对话 <span>{members.length}</span>
                </h2>
                {members.map((agent) => {
                  const sprite = resolveSpriteKey(
                    agent.avatar?.sprite,
                    agent.roleType,
                    agent.provider,
                  );
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      className="sb-member"
                      aria-pressed={agent.id === selectedAgentId}
                      title={`与 ${agent.name} 对话 · ${agent.title}`}
                      onClick={() => onAgent(agent.id)}
                    >
                      <span className="sb-portrait" data-sprite={sprite}>
                        <Character id={sprite} size={52} />
                      </span>
                      <span className="sb-member-text">
                        <strong>{agent.name}</strong>
                        <small>{agent.title}</small>
                      </span>
                      {agent.id === selectedAgentId && (
                        <Icon
                          name={terminalActive ? "terminal" : "message"}
                          size={14}
                        />
                      )}
                    </button>
                  );
                })}
              </section>
            )}
            <section className="sb-floor-list" aria-label="工作区列表">
              <h2>
                工作区
                <button
                  type="button"
                  className="btn-icon sb-create-btn"
                  disabled={preview}
                  onClick={onCreate}
                  title="新建工作区"
                  aria-label="添加工作区"
                >
                  <Icon name="plus" size={15} />
                </button>
              </h2>
              {visible.map(({ room, floor }) => (
                <button
                  type="button"
                  key={room.id}
                  className="sb-floor-item"
                  aria-pressed={room.id === selectedRoom?.id}
                  title={`${floor}F ${room.name}\n${room.folderPath}\n${room.agents.length} 位成员`}
                  onClick={() => onRoom(room.id)}
                >
                  <Icon name="folder" size={15} />
                  <span className="sb-floor-name">{room.name}</span>
                  <span className="sb-floor-no">{floor}F</span>
                </button>
              ))}
              {visible.length === 0 && (
                <p className="sb-empty">
                  {rooms.length ? "没有匹配的工作区" : "还没有工作区"}
                </p>
              )}
            </section>
          </div>
        </div>
      )}
    </nav>
  );
}
