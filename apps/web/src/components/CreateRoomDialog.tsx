import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  CliProvider,
  RoomConfig,
  ReasoningEffort,
} from "@agent-office/shared";
import { api } from "../api/client";
import { Icon } from "./Icon";
import { ModelSelector } from "./ModelSelector";
import { ReasoningSelector } from "./ReasoningSelector";
import { ENGINE_IDS, ENGINE_LABELS, engineTargetLabel } from "../engines";

interface CreateRoomDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (created: RoomConfig) => void;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function CreateRoomDialog({
  open,
  onClose,
  onCreated,
}: CreateRoomDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [creating, setCreating] = useState(false);
  const [roomName, setRoomName] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const [roomPreviewUrl, setRoomPreviewUrl] = useState("");
  const [provider, setProvider] = useState<CliProvider>("codex");
  const [leadModel, setLeadModel] = useState("");
  const [leadEffort, setLeadEffort] = useState<ReasoningEffort | "">("");
  const [theme, setTheme] = useState<RoomConfig["theme"]>("modern");
  const [error, setError] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Clear a stale error on close so the next open starts clean.
  function close() {
    setError("");
    onClose();
  }

  function resetFields() {
    setRoomName("");
    setFolderPath("");
    setRoomPreviewUrl("");
    setLeadModel("");
    setLeadEffort("");
    setError("");
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (creating) return;
    setCreating(true);
    setError("");
    try {
      const created = await api.createRoom({
        name: roomName.trim(),
        folderPath: folderPath.trim(),
        previewUrl: roomPreviewUrl.trim() || undefined,
        leadProvider: provider,
        leadModel: leadModel.trim() || undefined,
        leadReasoningEffort: leadEffort || undefined,
        theme,
      });
      resetFields();
      onCreated(created);
    } catch (err) {
      setError(`创建失败：${message(err)}`);
    } finally {
      setCreating(false);
    }
  }

  async function handleCreateStandalonePreset() {
    if (creating) return;
    setCreating(true);
    setError("");
    try {
      const created = await api.createStandaloneSiteStudio({
        name: roomName.trim() || undefined,
        folderPath: folderPath.trim() || undefined,
        previewUrl: roomPreviewUrl.trim() || undefined,
      });
      resetFields();
      onCreated(created);
    } catch (err) {
      setError(`预设创建失败：${message(err)}`);
    } finally {
      setCreating(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="create-dialog"
      aria-labelledby="create-workspace-title"
      onCancel={(e) => {
        if (creating) e.preventDefault();
        else close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !creating) close();
      }}
    >
      <form onSubmit={handleSubmit}>
        <header>
          <span className="dialog-icon">
            <Icon name="building" size={22} />
          </span>
          <button
            type="button"
            className="btn-icon"
            aria-label="关闭新建工作区"
            disabled={creating}
            onClick={close}
          >
            <Icon name="close" size={16} />
          </button>
        </header>
        <h2 id="create-workspace-title">新建工作区</h2>
        <div className="preset-studio-banner">
          <div>
            <strong>独立站增长与优化室（预设）</strong>
            <p>
              一键装配 1 主管 + 5
              专员（SEO/AI收录、CRO转化、性能工程、多语文案、QA巡检）及长期记忆模板
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={creating}
            onClick={handleCreateStandalonePreset}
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
            {typeof window !== "undefined" &&
              window.agentOfficeDesktop?.isDesktop && (
                <button
                  type="button"
                  className="btn folder-picker-btn"
                  onClick={async () => {
                    const picked =
                      await window.agentOfficeDesktop?.pickDirectory();
                    if (picked) {
                      setFolderPath(picked);
                      if (!roomName.trim()) {
                        const base = picked
                          .replace(/[\\/]+$/, "")
                          .split(/[\\/]/)
                          .pop();
                        if (base) setRoomName(base);
                      }
                    }
                  }}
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
                setLeadEffort("");
              }}
            >
              {ENGINE_IDS.map((id) => (
                <option value={id} key={id}>
                  {ENGINE_LABELS[id]}
                </option>
              ))}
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
          主管{engineTargetLabel(provider)}
          <ModelSelector
            key={provider}
            provider={provider}
            value={leadModel}
            onChange={(model) => {
              setLeadModel(model);
              setLeadEffort("");
            }}
            ariaLabel={`主管${engineTargetLabel(provider)}`}
          />
        </label>
        <ReasoningSelector
          label="主管思考程度"
          provider={provider}
          model={leadModel}
          value={leadEffort}
          onChange={({ model, reasoningEffort }) => {
            setLeadModel(model);
            setLeadEffort(reasoningEffort);
          }}
        />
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
