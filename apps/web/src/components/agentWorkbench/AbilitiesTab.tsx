import type { RoomConfig } from "@agent-office/shared";

interface Props {
  room: RoomConfig;
  skills: string[];
  mcpServers: string[];
  onToggleSkill: (skillId: string) => void;
  onToggleMcp: (serverName: string) => void;
  /** 未提供时隐藏「管理公共库」入口。 */
  onOpenLibrary?: (page: "skills" | "mcp") => void;
}

/** 从工作区公共库中为成员勾选 Skills 与外部 MCP；内置 orchestrator MCP 始终注入，不在此列出。 */
export function AbilitiesTab({
  room,
  skills,
  mcpServers,
  onToggleSkill,
  onToggleMcp,
  onOpenLibrary,
}: Props) {
  return (
    <div className="memory-modal-body task-detail-scroll">
      <div className="agent-cfg-grid">
        <section className="task-detail-box">
          <div className="workbench-sec-head">
            <strong>分配专业 Skills</strong>
            {onOpenLibrary && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onOpenLibrary("skills")}
              >
                管理工作区公共 Skill 库 →
              </button>
            )}
          </div>
          {room.skills.length === 0 ? (
            <p className="muted">
              当前工作区尚未登记自定义 Skill，可点击右上角前往公共库添加。
            </p>
          ) : (
            <div className="ability-check-list">
              {room.skills.map((sk) => {
                const checked = skills.includes(sk.id);
                return (
                  <label
                    key={sk.id}
                    className={`ability-check-card ${checked ? "is-checked" : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleSkill(sk.id)}
                    />
                    <div>
                      <strong>{sk.id}</strong>
                      <small>{sk.path}</small>
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </section>

        <section className="task-detail-box">
          <div className="workbench-sec-head">
            <strong>分配外部 MCP 服务</strong>
            {onOpenLibrary && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onOpenLibrary("mcp")}
              >
                管理工作区公共 MCP →
              </button>
            )}
          </div>
          <p className="muted" style={{ marginBottom: 8 }}>
            内置团队协作与记忆服务 <code>agent-office-orchestrator</code>{" "}
            已默认注入全部成员。
          </p>
          {room.mcpServers.length === 0 ? (
            <p className="muted">当前工作区暂无额外外部 MCP 服务。</p>
          ) : (
            <div className="ability-check-list">
              {room.mcpServers.map((srv) => {
                const checked = mcpServers.includes(srv.name);
                return (
                  <label
                    key={srv.name}
                    className={`ability-check-card ${checked ? "is-checked" : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleMcp(srv.name)}
                    />
                    <div>
                      <strong>{srv.name}</strong>
                      <small>{srv.transport}</small>
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
