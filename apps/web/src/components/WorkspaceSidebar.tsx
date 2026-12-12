import { useState } from "react";
import type { RoomConfig } from "@agent-office/shared";
import { Icon } from "./Icon";
import { RoomRecovery } from "./RoomRecovery";
import { buildingFloors } from "../game/buildingModel";
import "../styles/workspaceSidebar.css";

export interface WorkspaceSidebarProps {
  rooms: RoomConfig[];
  selectedRoom: RoomConfig | null;
  preview: boolean;
  collapsed: boolean;
  onToggle: () => void;
  onRoom: (id: string) => void;
  onCreate: () => void;
}

const normalize = (v: string) =>
  v.trim().toLocaleLowerCase().replace(/\\/g, "/");

export function WorkspaceSidebar({
  rooms,
  selectedRoom,
  preview,
  collapsed,
  onToggle,
  onRoom,
  onCreate,
}: WorkspaceSidebarProps) {
  const [query, setQuery] = useState("");
  const floors = buildingFloors(rooms);
  const q = normalize(query);
  const visible = q
    ? floors.filter(({ room }) =>
        normalize(`${room.name}\n${room.folderPath}`).includes(q),
      )
    : floors;

  return (
    <nav
      className={`studio-sidebar ${collapsed ? "is-collapsed" : ""}`}
      aria-label="工作区导航"
    >
      <button
        type="button"
        className="sb-create-btn"
        disabled={preview}
        onClick={onCreate}
        title={preview ? "预览模式不可新建" : "新建工作区"}
      >
        <Icon name="plus" size={15} />
        {!collapsed && <span>新建工作区</span>}
      </button>

      {!collapsed && rooms.length > 6 && (
        <label className="sb-search">
          <Icon name="search" size={14} />
          <input
            type="search"
            placeholder="搜索工作区"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      )}

      <div className="sb-floor-list" role="list" aria-label="工作区列表">
        {visible.map(({ room, floor }) => {
          const active = room.id === selectedRoom?.id;
          return (
            <button
              key={room.id}
              type="button"
              role="listitem"
              className={`sb-floor-item ${active ? "is-active" : ""}`}
              aria-pressed={active}
              title={`${floor}F ${room.name}\n${room.folderPath}\n${room.agents.length} 位成员`}
              onClick={() => onRoom(room.id)}
            >
              <span className="sb-floor-no">{floor}F</span>
              {!collapsed && <span className="sb-floor-name">{room.name}</span>}
            </button>
          );
        })}
        {!collapsed && visible.length === 0 && (
          <p className="sb-empty">
            {rooms.length ? "没有匹配的工作区" : "还没有工作区"}
          </p>
        )}
      </div>

      <div className="sb-footer">
        {!preview && (
          <RoomRecovery
            collapsed={collapsed}
            selectedId={selectedRoom?.id}
            revision={rooms.map(room => room.id + ":" + room.updatedAt).join("|")}
          />
        )}
        <button
          type="button"
          className="sb-tool-btn sb-collapse"
          onClick={onToggle}
          aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"}
          title={collapsed ? "展开侧边栏" : "收起侧边栏"}
        >
          <Icon
            name={collapsed ? "chevron-right" : "chevron-left"}
            size={15}
          />
          {!collapsed && <span>收起</span>}
        </button>
      </div>
    </nav>
  );
}
