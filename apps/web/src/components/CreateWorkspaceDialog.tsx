import { useEffect, useRef, useState, type FormEvent } from "react";
import type { CliProvider, RoomConfig } from "@agent-office/shared";
import { api } from "../api/client";
import { Icon } from "./Icon";
import { ModelSelector } from "./ModelSelector";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface Props {
  open: boolean;
  onClose: () => void;
  onCreated: (room: RoomConfig) => void;
}

/** Native modal for creating a workspace from a local folder or the standalone-site preset. */
export function CreateWorkspaceDialog({ open, onClose, onCreated }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [roomName, setRoomName] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const [roomPreviewUrl, setRoomPreviewUrl] = useState("");
  const [provider, setProvider] = useState<CliProvider>("codex");
  const [leadModel, setLeadModel] = useState("");
  const [theme, setTheme] = useState<RoomConfig["theme"]>("modern");

  useEffect(() => {
    if (open) {
      setError("");
      dialogRef.current?.showModal();
    } else dialogRef.current?.close();
  }, [open]);

  async function submit(create: () => Promise<RoomConfig>, failurePrefix: string) {
    if (creating) return;
    setCreating(true);
    setError("");
    try {
      const created = await create();
      setRoomName("");
      setFolderPath("");
      setRoomPreviewUrl("");
      setLeadModel("");
      onCreated(created);
    } catch (e) {
      setError(`${failurePrefix}：${message(e)}`);
    } finally {
      setCreating(false);
    }
  }

  function createRoom(e: FormEvent) {
    e.preventDefault();
    void submit(
      () =>
        api.createRoom({
          name: roomName.trim(),
          folderPath: folderPath.trim(),
          previewUrl: roomPreviewUrl.trim() || undefined,
          leadProvider: provider,
          leadModel: leadModel.trim() || undefined,
          theme,
        }),
      "创建失败",
    );
  }

  function createStandalonePreset() {
    void submit(
      () =>
        api.createStandaloneSiteStudio({
          name: roomName.trim() || undefined,
          folderPath: folderPath.trim() || undefined,
          previewUrl: roomPreviewUrl.trim() || undefined,
        }),
      "预设创建失败",
    );
  }

  async function pickFolder() {
    const picked = await window.agentOfficeDesktop?.pickDirectory();
    if (!picked) return;
    setFolderPath(picked);
    if (!roomName.trim()) {
      const base = picked
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop();
      if (base) setRoomName(base);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="create-dialog"
      aria-labelledby="create-workspace-title"
      onCancel={(e) => {
        if (creating) e.preventDefault();
        else onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !creating) onClose();
      }}
    >
      <form onSubmit={createRoom}>
        <header>
          <span className="dialog-icon">
            <Icon name="building" size={22} />
          </span>
          <button
            type="button"
            className="btn-icon"
            aria-label="关闭新建工作区"
            disabled={creating}
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </header>
        <h2 id="create-workspace-title">新建工作区</h2>
        <div className="preset-studio-banner">
          <div>
            <strong>独立站增长与优化室（预设）</strong>
            <p>
              一键装配 1 主管 + 5 专员（SEO/AI收录、CRO转化、性能工程、多语文案、QA巡检）及长期记忆模板
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={creating}
            onClick={createStandalonePreset}
          >
            一键套用创建
          </button>
        </div>
        <label>
          工作区名称
          <input
            className="field-input"
            autoFocus
            required
            maxLength={60}
            value={roomName}
            onChange={(e) => setRoomName(e.target.value)}
          />
        </label>
        <label>
          文件夹绝对路径
          <div className="folder-picker-row">
            <input
              className="field-input"
              required
              value={folderPath}
              onChange={(e) => setFolderPath(e.target.value)}
            />
            {window.agentOfficeDesktop?.isDesktop && (
              <button
                type="button"
                className="btn folder-picker-btn"
                onClick={() => void pickFolder()}
              >
                <Icon name="folder" size={14} />
                <span>浏览…</span>
              </button>
            )}
          </div>
        </label>
        <label>
          在线预览网址（可选）
          <input
            className="field-input"
            placeholder="例如 http://127.0.0.1:3002/zh"
            value={roomPreviewUrl}
            onChange={(e) => setRoomPreviewUrl(e.target.value)}
          />
        </label>
        <div className="form-columns">
          <label>
            主管执行引擎
            <select
              className="field-input"
              value={provider}
              onChange={(e) => {
                setProvider(e.target.value as CliProvider);
                setLeadModel("");
              }}
            >
              <option value="codex">Codex CLI</option>
              <option value="antigravity">Antigravity CLI</option>
            </select>
          </label>
          <label>
            主题
            <select
              className="field-input"
              value={theme}
              onChange={(e) => setTheme(e.target.value as RoomConfig["theme"])}
            >
              <option value="modern">暖木办公室</option>
              <option value="retro">复古资料室</option>
              <option value="studio">创意工作室</option>
            </select>
          </label>
        </div>
        <label>
          主管指定模型
          <ModelSelector
            provider={provider}
            value={leadModel}
            onChange={setLeadModel}
            ariaLabel="主管指定模型"
          />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button
          type="submit"
          className="btn btn-primary full-width"
          disabled={creating || !roomName.trim() || !folderPath.trim()}
        >
          <Icon name="plus" size={16} />
          {creating ? "创建中…" : "创建工作区"}
        </button>
      </form>
    </dialog>
  );
}
