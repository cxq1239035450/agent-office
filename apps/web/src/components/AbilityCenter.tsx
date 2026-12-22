import { useEffect, useRef, useState } from "react";
import type { RoomConfig } from "@agent-office/shared";
import { Icon } from "./Icon";
import { CapabilityLibrary } from "./CapabilityLibrary";
import "../styles/capabilities.css";

export type CapabilityPage = "skills" | "mcp";
export type EditGuard = { dirty: boolean; busy: boolean; stale?: boolean };

export interface EditorProps {
  room: RoomConfig;
  onRefresh: () => Promise<void>;
  onGuard: (guard: EditGuard) => void;
}

export function AbilityCenter({
  room,
  initialPage,
  returnLabel,
  onClose,
  onRefresh,
  onOpenMember,
}: {
  room: RoomConfig;
  initialPage: CapabilityPage;
  returnLabel?: string;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onOpenMember: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<CapabilityPage>(initialPage);
  const [guard, setGuard] = useState<EditGuard>({ dirty: false, busy: false });

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (guard.dirty || guard.busy) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [guard]);

  const canLeave = () =>
    !guard.busy &&
    (!guard.dirty || window.confirm("放弃尚未保存的配置更改？")) &&
    (!guard.stale ||
      window.confirm(
        "配置已保存，但列表尚未刷新。离开后可能看到旧数据，仍要离开？",
      ));

  const navigate = (next: CapabilityPage) => {
    if (next === page) return;
    if (canLeave()) {
      setGuard({ dirty: false, busy: false });
      setPage(next);
    }
  };

  const close = () => {
    if (canLeave()) onClose();
  };

  return (
    <dialog
      ref={dialog}
      className="ability-center"
      aria-labelledby="ability-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <header className="ability-header">
        <div>
          <Icon name="layers" size={26} />
          <h1 id="ability-title">工作区公共能力库</h1>
        </div>
        <button className="btn" onClick={close} disabled={guard.busy}>
          <Icon name="chevron-left" size={16} />
          {returnLabel ?? "返回工作室"}
        </button>
      </header>

      <div className="ability-layout">
        <nav className="ability-nav" aria-label="公共能力库导航">
          <strong
            className="ability-room"
            aria-label={`当前工作区：${room.name}`}
          >
            <Icon name="building" />
            {room.name}
          </strong>
          <p className="ability-path" title={room.folderPath}>
            {room.folderPath}
          </p>
          {(
            [
              ["skills", "spark", "工作区 Skill 库"],
              ["mcp", "plug", "工作区 MCP"],
            ] as const
          ).map(([key, icon, label]) => (
            <button
              key={key}
              aria-current={page === key ? "page" : undefined}
              className={page === key ? "active" : ""}
              onClick={() => navigate(key)}
              disabled={guard.busy}
            >
              <Icon name={icon} />
              {label}
            </button>
          ))}
          <p
            className="muted"
            style={{ marginTop: 14, fontSize: 12, lineHeight: 1.5 }}
          >
            在办公区右键点击成员，选择「配置与记忆」，即可勾选挂载这里登记的公共
            Skill 与 MCP。
          </p>
        </nav>

        <main className="ability-content">
          <CapabilityLibrary
            key={`${room.id}:${page}`}
            room={room}
            mode={page}
            onGuard={setGuard}
            onRefresh={onRefresh}
            onMember={(id) => {
              if (canLeave()) onOpenMember(id);
            }}
          />
        </main>
      </div>
    </dialog>
  );
}
