import { useEffect, useId, useRef, useState } from "react";
import type {
  DeliveryAssignment,
  DeliverySummary,
  TaskRecord,
} from "@agent-office/shared";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  ClipboardCheck,
  Copy,
  FileText,
  Link2,
  RotateCw,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { previewDelivery } from "../game/preview";
import {
  copyDeliveryText,
  deliveryEvidence,
  deliveryMode,
  deliveryState,
} from "./deliveryModel";
import { Button } from "./ui/button";
import { CollaborationBoard } from "./CollaborationStatus";
import { stepLabel, receiptTotal } from "./collaborationPresentation";
import "../styles/deliverySummary.css";

function DeliveryRow({
  item,
  first,
  onOpenTask,
}: {
  item: DeliveryAssignment;
  first: boolean;
  onOpenTask?: (id: string) => void;
}) {
  const [open, setOpen] = useState(first);
  const detailId = useId();
  const { text, tone } = deliveryState(item);
  const Icon =
    tone === "success"
      ? CircleCheck
      : tone === "busy"
        ? CircleDashed
        : tone === "muted"
          ? Circle
          : CircleAlert;
  return (
    <div className="delivery-row" data-tone={tone}>
      <button
        type="button"
        className="delivery-toggle"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen(!open)}
      >
        <Icon className="delivery-icon" size={23} aria-hidden="true" />
        <span className="delivery-row-title">
          <span>
            <strong>{item.agentName}</strong>
            {item.step && !item.goal.startsWith(stepLabel(item.step)) && (
              <span>{stepLabel(item.step)}</span>
            )}
            <span className="delivery-state">{text}</span>
          </span>
          <span>{item.goal}</span>
          {item.dependencies.length > 0 && (
            <span className="delivery-deps">
              <Link2 size={14} aria-hidden="true" />
              依赖 {item.dependencies.join("、")}
            </span>
          )}
        </span>
        <ChevronDown size={19} aria-hidden="true" />
      </button>
      <div id={detailId} hidden={!open} className="delivery-detail">
        {open && (
          <>
            <dl>
              {deliveryEvidence(item).map((field) => (
                <div className="delivery-field" key={field.label}>
                  <dt>{field.label}</dt>
                  <dd>
                    {field.lines.map((line, i) =>
                      field.fileList ? (
                        <span
                          className="delivery-file"
                          key={i}
                          title={line}
                          aria-label={line}
                        >
                          <FileText size={16} aria-hidden="true" />
                          {line.split(/[\\/]/).pop()}
                        </span>
                      ) : (
                        <span key={i}>{line}</span>
                      ),
                    )}
                    {field.fileList && item.fileCount > item.files.length && (
                      <span>
                        另有 {item.fileCount - item.files.length} 个文件
                      </span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
            {onOpenTask && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onOpenTask(item.effectiveTaskId)}
              >
                查看任务详情
                <ArrowUpRight aria-hidden="true" />
              </Button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function DeliverySummaryContent({
  data,
  onOpenTask,
}: {
  data: DeliverySummary;
  onOpenTask?: (id: string) => void;
}) {
  const expected = receiptTotal(data.collaboration, data.status, data.total);
  return (
    <div className="delivery-content">
      <h3>{data.goal}</h3>
      <div className="delivery-meta">
        <span>{data.agentName}</span>
        <span>{deliveryMode(data)}</span>
        <span aria-live="polite">
          {data.settled}/{expected} 已回执
        </span>
      </div>
      <progress aria-label="已回执任务" value={data.settled} max={expected} />
      {data.collaboration && (
        <>
          {data.collaboration.requestedMode === "auto" && (
            <p>{data.collaboration.reason}</p>
          )}
          <CollaborationBoard
            trace={data.collaboration}
            onOpenTask={onOpenTask}
          />
        </>
      )}
      {data.summary && <p>{data.summary}</p>}
      <div className="delivery-heading">
        <h4>{data.delegated ? "分工与结果" : "任务结果"}</h4>
        <span>{data.total}</span>
      </div>
      {data.assignments.map((item, i) => (
        <DeliveryRow
          item={item}
          key={item.id}
          first={i === 0}
          onOpenTask={onOpenTask}
        />
      ))}
      {data.assignments.length < data.total && (
        <p>
          当前仅展示前 {data.assignments.length} 项，请在任务动态查看全部任务。
        </p>
      )}
    </div>
  );
}

interface Props {
  task: TaskRecord;
  byId: ReadonlyMap<string, TaskRecord>;
  preview?: boolean;
  onClose: () => void;
  onOpenTask: (id: string) => void;
}

/** Refresh only on changes in this turn's lineage. Unrelated agent heartbeats do not cause a fetch. */
function revisionFor(root: TaskRecord, byId: ReadonlyMap<string, TaskRecord>) {
  const related = [
    root,
    ...[...byId.values()].filter(
      (task) => task.roomId === root.roomId && task.parentTaskId === root.id,
    ),
  ];
  const seen = new Set<string>();
  const revisions = [];
  for (const task of related) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    revisions.push([
      task.id,
      task.status,
      task.completedAt,
      task.review?.updatedAt,
      task.mergedAt,
    ]);
    const id = task.review?.reworkTaskId;
    const next = id && byId.get(id);
    if (next && next.roomId === root.roomId && next.reworkOf === task.id)
      related.push(next);
  }
  return JSON.stringify(revisions);
}

/** Keep the same disclosure and destination on desktop and paired mobile devices. */
export function DeliverySummaryButton({
  task,
  byId,
  preview,
  onOpenTask,
  hasChildren,
}: Omit<Props, "onClose"> & { hasChildren?: boolean }) {
  const [open, setOpen] = useState(false);
  if (
    !open &&
    (task.reviewOf ||
      task.reworkOf ||
      !(
        hasChildren ||
        task.review ||
        task.report ||
        task.changedFiles?.length ||
        task.mandate?.includes("[蜂巢模式]") ||
        (task.routeMode === "router" && task.parentTaskId)
      ))
  )
    return null;
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        className="delivery-launch"
        type="button"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <ClipboardCheck aria-hidden="true" />
        交付摘要
      </Button>
      {open && (
        <DeliverySummarySheet
          key={task.id}
          task={task}
          byId={byId}
          preview={preview}
          onClose={() => setOpen(false)}
          onOpenTask={onOpenTask}
        />
      )}
    </>
  );
}

function DeliverySummarySheet({
  task,
  byId,
  preview,
  onClose,
  onOpenTask,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [data, setData] = useState<DeliverySummary | null>(() =>
    preview ? previewDelivery(task, byId) : null,
  );
  const [failure, setFailure] = useState(false);
  const [retry, setRetry] = useState(0);
  const [copied, setCopied] = useState<"idle" | "done" | "error">("idle");
  const revision = preview ? "" : revisionFor(task, byId);
  useEffect(() => {
    const el = dialog.current;
    if (el && !el.open) el.showModal();
  }, []);
  useEffect(() => {
    if (preview) return;
    const controller = new AbortController();
    api
      .getDeliverySummary(task.roomId, task.id, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) {
          setData(next);
          setFailure(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailure(true);
      });
    return () => controller.abort();
  }, [task.roomId, task.id, preview, revision, retry]);
  useEffect(() => {
    if (copied === "idle") return;
    const timer = window.setTimeout(() => setCopied("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  async function copy() {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(copyDeliveryText(data));
      setCopied("done");
    } catch {
      setCopied("error");
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className="delivery-sheet"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) dialog.current?.close();
      }}
    >
      <div className="delivery-shell">
        <header>
          <h2 id={titleId}>
            <ClipboardCheck size={24} aria-hidden="true" />
            交付摘要
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!data || failure}
            onClick={() => void copy()}
          >
            {copied === "done" ? (
              <Check aria-hidden="true" />
            ) : (
              <Copy aria-hidden="true" />
            )}
            <span aria-live="polite">
              {copied === "done"
                ? "已复制"
                : copied === "error"
                  ? "复制失败"
                  : "复制摘要"}
            </span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="关闭交付摘要"
            onClick={() => dialog.current?.close()}
          >
            <X aria-hidden="true" />
          </Button>
        </header>
        <div className="delivery-scroll">
          {failure && (
            <div role="alert" className="delivery-error">
              <span>
                {data
                  ? "更新失败，当前展示上次读取的结果。"
                  : "暂时无法读取交付摘要。"}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setFailure(false);
                  setRetry((n) => n + 1);
                }}
              >
                <RotateCw aria-hidden="true" />
                重试
              </Button>
            </div>
          )}
          {!data && !failure && <p role="status">正在读取交付记录…</p>}
          {data && (
            <DeliverySummaryContent
              data={data}
              onOpenTask={
                preview
                  ? undefined
                  : (id) => {
                      dialog.current?.close();
                      onOpenTask(id);
                    }
              }
            />
          )}
        </div>
      </div>
    </dialog>
  );
}
