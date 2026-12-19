import type { FormEvent } from "react";
import type { AgentMemorySnapshot, LessonEntry } from "@agent-office/shared";
import { MemoryQuickForm } from "./MemoryQuickForm";

export type PlaybookView = "playbook" | "lessons";

const KIND_LABELS: Record<LessonEntry["kind"], string> = {
  insight: "项目认知",
  playbook: "SOP进化",
  pitfall: "避坑记录",
  feedback: "人工反馈",
};

interface Props {
  view: PlaybookView;
  onViewChange: (view: PlaybookView) => void;
  snapshot: AgentMemorySnapshot | null;
  loading: boolean;
  agentName: string | undefined;
  saving: boolean;
  quickInput: string;
  onQuickInputChange: (value: string) => void;
  onQuickSubmit: (e: FormEvent) => void;
  playbookDraft: string;
  onPlaybookDraftChange: (value: string) => void;
}

/** 自我进化 SOP 编辑与只读的复盘沉淀日志（lessons.jsonl 最近条目）。 */
export function PlaybookTab({
  view,
  onViewChange,
  snapshot,
  loading,
  agentName,
  saving,
  quickInput,
  onQuickInputChange,
  onQuickSubmit,
  playbookDraft,
  onPlaybookDraftChange,
}: Props) {
  return (
    <div className="memory-modal-body">
      <div className="workbench-inline-bar">
        <div className="workbench-seg" role="group" aria-label="SOP 与复盘切换">
          <button
            type="button"
            className={view === "playbook" ? "is-active" : ""}
            onClick={() => onViewChange("playbook")}
          >
            自我进化 SOP (playbook.md)
          </button>
          <button
            type="button"
            className={view === "lessons" ? "is-active" : ""}
            onClick={() => onViewChange("lessons")}
          >
            复盘沉淀日志 ({snapshot?.recentLessons.length ?? 0})
          </button>
        </div>
      </div>

      {loading && !snapshot ? (
        <div className="memory-empty">正在读取本地 SOP 与复盘记录…</div>
      ) : view === "lessons" ? (
        <div className="lessons-feed">
          {!snapshot?.recentLessons.length ? (
            <p className="memory-empty">
              暂无自动复盘条目。成员在执行任务中沉淀项目认知、更新 SOP
              或收到反馈后会自动归档于此。
            </p>
          ) : (
            snapshot.recentLessons.map((item, idx) => (
              <div key={`${item.timestamp}-${idx}`} className="lesson-row">
                <div className="lesson-meta">
                  <span className={`lesson-kind kind-${item.kind}`}>
                    {KIND_LABELS[item.kind] ?? item.kind}
                  </span>
                  <time>
                    {new Date(item.timestamp).toLocaleString("zh-CN")}
                  </time>
                </div>
                <p>{item.summary}</p>
              </div>
            ))
          )}
        </div>
      ) : (
        <>
          <MemoryQuickForm
            placeholder={`为 ${agentName} 新增一条执行准则（例：修改路由后必须先运行 typecheck）…`}
            submitLabel="新增准则"
            value={quickInput}
            saving={saving}
            onChange={onQuickInputChange}
            onSubmit={onQuickSubmit}
          />

          <textarea
            className="memory-editor"
            spellCheck={false}
            value={playbookDraft}
            onChange={(e) => onPlaybookDraftChange(e.target.value)}
          />
        </>
      )}
    </div>
  );
}
