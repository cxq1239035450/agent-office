import { useEffect, useRef, useState } from "react";
import type {
  FileContentPreview,
  ReviewComment,
  TaskRecord,
  WorktreeDiffResult,
} from "@agent-office/shared";
import { Icon } from "./Icon";
import { mergeBlockReason } from "./TaskReviewPanel";
import { DiffReview } from "./DiffReview";
import "../styles/memoryModal.css";

interface FilePreviewProps {
  mode: "file";
  title: string;
  preview: FileContentPreview | null;
  loading: boolean;
  error?: string;
  onClose: () => void;
}

interface DiffPreviewProps {
  mode: "diff";
  title: string;
  diff: WorktreeDiffResult | null;
  task?: TaskRecord;
  loading: boolean;
  merged?: boolean;
  error?: string;
  onMerge: () => Promise<void>;
  onRework?: (comments: ReviewComment[]) => Promise<void>;
  onClose: () => void;
}

type Props = FilePreviewProps | DiffPreviewProps;

export function CodePreviewModal(props: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [merging, setMerging] = useState(false);
  const mergeReason =
    props.mode === "diff"
      ? mergeBlockReason(
          props.task?.id === props.diff?.taskId ? props.task : undefined,
        )
      : undefined;

  useEffect(() => {
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) {
      dlg.showModal();
    }
  }, []);

  const handleMerge = async () => {
    if (props.mode !== "diff" || props.merged || mergeReason || merging) return;
    setMerging(true);
    try {
      await props.onMerge();
    } finally {
      setMerging(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="memory-modal"
      aria-labelledby="code-preview-title"
      onClose={props.onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div className="memory-modal-shell">
        <header className="memory-modal-header">
          <div className="memory-modal-title-wrap">
            <h2 id="code-preview-title">{props.title}</h2>
            {props.mode === "diff" && props.diff?.worktreeBranch && (
              <div className="memory-folder-line">
                <code>分支: {props.diff.worktreeBranch}</code>
                <span className="muted">
                  共 {props.diff.files.length} 个变更文件
                </span>
              </div>
            )}
            {props.mode === "file" && props.preview && (
              <div className="memory-folder-line">
                <code>{props.preview.path}</code>
                <span className="muted">
                  {(props.preview.size / 1024).toFixed(1)} KB
                  {props.preview.truncated ? " (已截断)" : ""}
                </span>
              </div>
            )}
          </div>
          <button
            type="button"
            className="btn-icon"
            aria-label="关闭预览"
            onClick={props.onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        {props.error && (
          <div className="memory-banner is-error" role="alert">
            {props.error}
          </div>
        )}

        <div className="memory-modal-body">
          {props.loading ? (
            <div className="memory-empty">正在读取内容…</div>
          ) : props.mode === "diff" && props.diff ? (
            <>
              {props.diff.files.length > 0 && (
                <div className="diff-file-pills">
                  {props.diff.files.map((f) => (
                    <span key={f.path} className="diff-file-pill">
                      <em>{f.status === "??" ? "A" : f.status}</em>
                      {f.path}
                    </span>
                  ))}
                </div>
              )}
              <DiffReview
                key={props.diff.taskId}
                diff={props.diff}
                task={props.task}
                onRework={props.onRework}
              />
            </>
          ) : props.mode === "file" && props.preview ? (
            <pre className="code-preview-box">{props.preview.content}</pre>
          ) : null}
        </div>

        <footer className="memory-modal-footer">
          <span className="muted">
            {props.mode === "diff"
              ? (mergeReason ??
                "合并会将隔离分支中的新增/修改文件直接同步回主工作区，触发本地站点热更新")
              : "只读文件预览"}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn" onClick={props.onClose}>
              关闭
            </button>
            {props.mode === "diff" &&
              props.diff &&
              props.diff.files.length > 0 && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={merging || props.merged || Boolean(mergeReason)}
                  title={mergeReason}
                  onClick={handleMerge}
                >
                  <Icon name="check" size={14} />
                  {props.merged
                    ? "已合并至主目录"
                    : merging
                      ? "合并中…"
                      : "一键合并到主目录"}
                </button>
              )}
          </div>
        </footer>
      </div>
    </dialog>
  );
}
