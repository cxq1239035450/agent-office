import { useMemo, useState } from "react";
import type {
  ReviewComment,
  TaskRecord,
  WorktreeDiffResult,
} from "@agent-office/shared";
import { MessageSquarePlus, Send, Trash2 } from "lucide-react";
import { Button } from "./ui/button";
import "../styles/diffReview.css";

type LineKind = "add" | "del" | "context" | "meta";
type DiffLine = {
  key: string;
  kind: LineKind;
  text: string;
  oldLine?: number;
  newLine?: number;
};
type DiffFile = { path: string; lines: DiffLine[] };
type Note = ReviewComment & { id: number; rowKey?: string };

/** Parse unified diff output while retaining both old and new source line numbers. */
export function parseUnifiedDiff(diff: WorktreeDiffResult): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let oldLine = 0;
  let newLine = 0;
  let sequence = 0;
  const startFile = (path: string) => {
    file = { path, lines: [] };
    files.push(file);
  };
  for (const text of diff.diffText.split(/\r?\n/)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(text);
    if (header) {
      startFile(header[2]);
      continue;
    }
    if (text.startsWith("+++ ")) {
      const path = text.slice(4).replace(/^b\//, "").replace(/\t.*$/, "");
      if (!file || file.path !== path) startFile(path);
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      if (!file) startFile(diff.files[0]?.path ?? "改动");
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      file!.lines.push({ key: `m${sequence++}`, kind: "meta", text });
      continue;
    }
    if (!file) {
      if (!text.trim()) continue;
      startFile(diff.files[0]?.path ?? "改动");
    }
    if (
      /^(---|Index:|index |new file|deleted file|similarity|rename |\\ No newline)/.test(
        text,
      )
    )
      continue;
    const kind: LineKind = text.startsWith("+")
      ? "add"
      : text.startsWith("-")
        ? "del"
        : text.startsWith(" ")
          ? "context"
          : "meta";
    const currentOld = kind === "add" || kind === "meta" ? undefined : oldLine;
    const currentNew = kind === "del" || kind === "meta" ? undefined : newLine;
    file!.lines.push({
      key: `l${sequence++}`,
      kind,
      text: kind === "meta" ? text : text.slice(1),
      oldLine: currentOld,
      newLine: currentNew,
    });
    if (currentOld !== undefined) oldLine += 1;
    if (currentNew !== undefined) newLine += 1;
  }
  return files;
}

function commentLabel(path: string, line?: number) {
  return `${path}${line ? ` 第 ${line} 行` : ""}`;
}

/** Line-oriented review: notes stay beside their source line and become one repair request. */
export function DiffReview({
  diff,
  task,
  onRework,
}: {
  diff: WorktreeDiffResult;
  task?: TaskRecord;
  onRework?: (comments: ReviewComment[]) => Promise<void>;
}) {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [editor, setEditor] = useState<{
    path: string;
    line?: number;
    rowKey?: string;
  }>();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState("");
  const reviewable = Boolean(
    onRework &&
    task?.status === "completed" &&
    !task.mergedAt &&
    !task.reviewOf &&
    !["reviewing", "reworking", "superseded"].includes(
      task.review?.status ?? "",
    ),
  );

  function open(path: string, line?: number, rowKey?: string) {
    const existing = notes.find(
      (note) =>
        note.path === path && note.line === line && note.rowKey === rowKey,
    );
    setEditor({ path, line, rowKey });
    setDraft(existing?.text ?? "");
    setSent("");
    setError("");
  }
  function save() {
    if (!editor || !draft.trim()) return;
    const text = draft.trim();
    setNotes((current) => {
      const found = current.find(
        (note) =>
          note.path === editor.path &&
          note.line === editor.line &&
          note.rowKey === editor.rowKey,
      );
      if (found)
        return current.map((note) =>
          note.id === found.id ? { ...note, text } : note,
        );
      return [
        ...current,
        {
          id: Date.now(),
          path: editor.path,
          line: editor.line,
          rowKey: editor.rowKey,
          text,
        },
      ];
    });
    setEditor(undefined);
    setDraft("");
  }
  async function send() {
    if (!onRework || !notes.length || busy) return;
    setBusy(true);
    setError("");
    try {
      await onRework(
        notes.map(({ path, line, text }) => ({ path, line, text })),
      );
      setNotes([]);
      setSent(`已把批注发回 ${task?.agentName ?? "原员工"} 返工。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="diff-review">
      {reviewable && (
        <p className="diff-review-help">
          点击行末的批注图标写下修改意见；所有批注会作为一次返工发给{" "}
          {task?.agentName}。
        </p>
      )}
      {files.map((file) => (
        <section className="diff-review-file" key={file.path}>
          <header>
            <code>{file.path}</code>
            {reviewable && (
              <button type="button" onClick={() => open(file.path)}>
                <MessageSquarePlus size={13} aria-hidden="true" />
                文件批注
              </button>
            )}
          </header>
          <div
            className="diff-review-lines"
            role="table"
            aria-label={`${file.path} 改动`}
          >
            {file.lines.map((line) => {
              const number = line.newLine ?? line.oldLine;
              const note =
                number === undefined
                  ? undefined
                  : notes.find(
                      (item) =>
                        item.path === file.path && item.rowKey === line.key,
                    );
              const editing =
                editor?.path === file.path && editor.rowKey === line.key;
              return (
                <div key={line.key}>
                  <div
                    className={`diff-review-line is-${line.kind}`}
                    role="row"
                  >
                    <span className="diff-review-number" role="cell">
                      {line.oldLine ?? ""}
                    </span>
                    <span className="diff-review-number" role="cell">
                      {line.newLine ?? ""}
                    </span>
                    <code role="cell">{line.text || " "}</code>
                    {reviewable && number !== undefined && (
                      <button
                        type="button"
                        className="diff-review-comment-button"
                        aria-label={`批注 ${commentLabel(file.path, number)}`}
                        title={`批注 ${commentLabel(file.path, number)}`}
                        onClick={() => open(file.path, number, line.key)}
                      >
                        <MessageSquarePlus size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  {note && (
                    <div className="diff-review-note">
                      <strong>你的批注</strong>
                      <span>{note.text}</span>
                      <button
                        type="button"
                        aria-label={`删除批注 ${commentLabel(note.path, note.line)}`}
                        onClick={() =>
                          setNotes((current) =>
                            current.filter((item) => item.id !== note.id),
                          )
                        }
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                  {editing && (
                    <div className="diff-review-editor">
                      <label>
                        批注 {commentLabel(file.path, number)}
                        <textarea
                          aria-label="批注内容"
                          rows={2}
                          autoFocus
                          value={draft}
                          onChange={(event) => setDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (
                              event.key === "Enter" &&
                              (event.ctrlKey || event.metaKey)
                            ) {
                              event.preventDefault();
                              save();
                            }
                          }}
                        />
                      </label>
                      <div>
                        <Button
                          size="xs"
                          onClick={save}
                          disabled={!draft.trim()}
                        >
                          保存批注
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => setEditor(undefined)}
                        >
                          取消
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {editor?.path === file.path && editor.line === undefined && (
            <div className="diff-review-editor">
              <label>
                批注 {file.path}
                <textarea
                  aria-label="批注内容"
                  rows={2}
                  autoFocus
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                />
              </label>
              <div>
                <Button size="xs" onClick={save} disabled={!draft.trim()}>
                  保存批注
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => setEditor(undefined)}
                >
                  取消
                </Button>
              </div>
            </div>
          )}
        </section>
      ))}
      {notes.some((note) => note.line === undefined) && (
        <ul className="diff-review-file-notes" aria-label="文件批注列表">
          {notes
            .filter((note) => note.line === undefined)
            .map((note) => (
              <li key={note.id}>
                <code>{note.path}</code>
                <span>{note.text}</span>
                <button
                  type="button"
                  aria-label={`删除批注 ${note.path}`}
                  onClick={() =>
                    setNotes((current) =>
                      current.filter((item) => item.id !== note.id),
                    )
                  }
                >
                  <Trash2 size={12} aria-hidden="true" />
                </button>
              </li>
            ))}
        </ul>
      )}
      {(reviewable || error || sent) && (
        <footer className="diff-review-footer">
          <span role="status">{sent || `${notes.length} 条批注`}</span>
          {error && <span role="alert">{error}</span>}
          {reviewable && (
            <Button
              size="sm"
              disabled={!notes.length || busy}
              onClick={() => void send()}
            >
              <Send size={14} aria-hidden="true" />
              {busy
                ? "正在发回…"
                : `发回修改${notes.length ? `（${notes.length} 条批注）` : ""}`}
            </Button>
          )}
        </footer>
      )}
    </div>
  );
}
