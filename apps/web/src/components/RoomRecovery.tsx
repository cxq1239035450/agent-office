import { useEffect, useRef, useState } from "react";
import { api, type RoomRecoveryEntry } from "../api/client";
import { Icon } from "./Icon";
import "../styles/roomRecovery.css";

function describe(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  try {
    const data = JSON.parse(raw);
    if (typeof data.message === "string") return data.message;
  } catch {
    // Network errors are plain text.
  }
  return raw;
}

/** Show inaccessible and removed rooms alongside the active team's saved versions. */
export function RoomRecovery({
  collapsed,
  selectedId,
  revision,
}: {
  collapsed: boolean;
  selectedId?: string;
  revision: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const requestId = useRef(0);
  const [entries, setEntries] = useState<RoomRecoveryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<{ key: string; id: string }>();
  const issueCount = entries.filter((entry) => entry.issue).length;
  const title = issueCount
    ? "工作室恢复 · " + issueCount + " 项异常"
    : "工作室恢复";

  async function refresh() {
    const id = ++requestId.current;
    setLoading(true);
    setError("");
    setSelected(undefined);
    try {
      const next = await api.listRoomRecovery();
      if (id === requestId.current) setEntries(next);
    } catch (err) {
      if (id === requestId.current) setError(describe(err));
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reload the list whenever the room revision changes
    void refresh();
    const requests = requestId;
    // Bumping the counter drops responses that arrive after unmount or a newer revision.
    return () => {
      requests.current++;
    };
  }, [revision]);

  async function recover(entry: RoomRecoveryEntry, backupId?: string) {
    if (saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const room = backupId
        ? await api.restoreRoom(entry.key, backupId)
        : await api.retryRoom(entry.key);
      setNotice(room.name + (backupId ? " 的配置已恢复。" : " 已重新加载。"));
      await refresh();
    } catch (err) {
      setError(describe(err));
    } finally {
      setSaving(false);
    }
  }

  const priority = (entry: RoomRecoveryEntry) =>
    entry.issue ? 0 : entry.removed ? 1 : entry.roomId === selectedId ? 2 : 3;

  return (
    <>
      <button
        type="button"
        className="sb-tool-btn sb-recovery"
        title={title}
        aria-label={title}
        onClick={() => {
          setNotice("");
          dialog.current?.showModal();
          void refresh();
        }}
      >
        <Icon name="clock" size={15} />
        {!collapsed && <span>工作室恢复</span>}
        {issueCount > 0 && <strong>{issueCount}</strong>}
      </button>
      <dialog
        ref={dialog}
        className="room-recovery"
        aria-labelledby="room-recovery-title"
        onClick={(event) => {
          if (!saving && event.target === event.currentTarget)
            dialog.current?.close();
        }}
        onCancel={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <div className="room-recovery-body">
          <header>
            <h2 id="room-recovery-title">工作室恢复</h2>
            <button
              className="btn-icon"
              type="button"
              disabled={saving || loading}
              aria-label="刷新备份"
              onClick={() => void refresh()}
            >
              <Icon name="refresh" size={16} />
            </button>
            <button
              className="btn-icon"
              type="button"
              disabled={saving}
              aria-label="关闭工作室恢复"
              onClick={() => dialog.current?.close()}
            >
              <Icon name="close" size={16} />
            </button>
          </header>
          <p>
            每个工作室最多保留 20
            个配置版本。恢复会替换成员和工作室设置，项目文件、记忆和任务历史保持不变。
          </p>
          {error && <p role="alert">{error}</p>}
          {notice && <p role="status">{notice}</p>}
          {loading ? (
            <p role="status">正在读取备份…</p>
          ) : (
            <>
              {!entries.length && !error && <p>暂无工作室记录。</p>}
              {[...entries]
                .sort((a, b) => priority(a) - priority(b))
                .map((entry) => {
                  const backupId =
                    selected?.key === entry.key ? selected.id : "";
                  const name = entry.name || entry.folderPath;
                  return (
                    <section key={entry.key}>
                      <div className="room-recovery-title">
                        <strong>{name}</strong>
                        {entry.removed ? (
                          <span>已移除</span>
                        ) : (
                          entry.roomId === selectedId &&
                          entry.roomId && <span>当前工作室</span>
                        )}
                      </div>
                      {entry.name && <p>{entry.folderPath}</p>}
                      {entry.issue && (
                        <p className="room-recovery-issue">{entry.issue}</p>
                      )}
                      <div className="room-recovery-actions">
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void recover(entry)}
                        >
                          {entry.removed ? "重新加入" : "重新加载"}
                        </button>
                        {entry.backups.length ? (
                          <select
                            aria-label={name + " 的配置版本"}
                            disabled={saving}
                            value={backupId}
                            onChange={(event) =>
                              setSelected({
                                key: entry.key,
                                id: event.target.value,
                              })
                            }
                          >
                            <option value="">
                              查看备份（{entry.backups.length}）
                            </option>
                            {entry.backups.map((version) => (
                              <option key={version.id} value={version.id}>
                                {new Date(version.createdAt).toLocaleString(
                                  "zh-CN",
                                )}{" "}
                                · {version.name} · {version.agentCount} 人
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span>暂无可用备份</span>
                        )}
                      </div>
                      {backupId && (
                        <div className="room-recovery-actions">
                          <span>将用所选版本替换当前配置。</span>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => setSelected(undefined)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="btn-primary"
                            disabled={saving}
                            onClick={() => void recover(entry, backupId)}
                          >
                            确认恢复
                          </button>
                        </div>
                      )}
                    </section>
                  );
                })}
            </>
          )}
        </div>
      </dialog>
    </>
  );
}
