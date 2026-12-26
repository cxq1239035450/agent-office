import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type {
  ResumeWorkflowRequest,
  RoomConfig,
  WorkflowAvailability,
  WorkflowRun,
} from "@agent-office/shared";
import { api } from "../api/client";
import { approvalPolicyLabel } from "./ApprovalPolicyMenu";
import { Icon } from "./Icon";
import { reviewTitle, reviewVerdict } from "./TaskReviewPanel";
import "../styles/workflows.css";

const statusLabels: Record<WorkflowRun["status"], string> = {
  running: "运行中",
  suspended: "待审批",
  completed: "已完成",
  failed: "失败",
  rejected: "已拒绝",
  reviewing: "复查中",
  changes_requested: "需要返工",
  blocked: "复查受阻",
};

const templates = {
  website: {
    label: "独立站维护",
    placeholder: "填写页面、具体改动和预期效果，例如：修复手机端商品页按钮遮挡",
    role: /建站|独立站|前端|开发|网站|维护|frontend|developer|web/i,
    requirements:
      "只修改目标页面及必要依赖。验证桌面与移动端布局、关键链接、询价入口和 SEO，检查构建结果。列出修改文件、验证步骤及未覆盖项，不提交生产表单或直接发布。",
  },
  translation: {
    label: "多语种翻译",
    placeholder:
      "填写源语言、目标语言和范围，例如：将结账页从中文翻译为英语和德语",
    role: /翻译|本地化|多语|译员|国际化|i18n|translat|localiz/i,
    requirements:
      "逐语种对照源文，保留型号、单位、术语、键名、占位符、链接和 HTML 标签。检查漏译、错译、切换语种和长文本溢出；列出改动、核对结果和待确认术语，不直接发布。",
  },
};

type Template = keyof typeof templates;

function suggestWorker(room: RoomConfig, template: Template) {
  return (
    room.agents.find((agent) => {
      const role = agent.title + " " + agent.name;
      return (
        agent.roleType === "worker" &&
        !/复查|复核|复审|审查|审核|校对|审校|质检|测试|验收|质量保证|review|tester|quality assurance|\bqa\b/i.test(
          role,
        ) &&
        templates[template].role.test(role)
      );
    })?.id ?? ""
  );
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

interface RunCardProps {
  run: WorkflowRun;
  onResume: (body: ResumeWorkflowRequest) => Promise<void>;
  onOpenTask: (id: string) => void;
}

export function WorkflowRunCard({ run, onResume, onOpenTask }: RunCardProps) {
  const [comment, setComment] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function decide(approved: boolean) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await onResume({ approved, comment: comment.trim() || undefined });
      setComment("");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <article className="workflow-run">
      <header>
        {run.review ? (
          <span
            className="review-badge"
            data-review={reviewVerdict(run.review)}
          >
            {reviewTitle(run.review)}
          </span>
        ) : (
          <span className="workflow-status" data-status={run.status}>
            {statusLabels[run.status]}
          </span>
        )}
        <time dateTime={run.createdAt}>
          {dateFormat.format(new Date(run.createdAt))}
        </time>
      </header>
      <p className="workflow-prompt">{run.prompt}</p>
      <p className="workflow-target">
        执行人 · {run.targetName || run.workerId || "历史记录未注明"}
      </p>
      {run.review?.reviewerName && (
        <p className="workflow-target">
          复查人 · {run.review.reviewerName} {run.review.reviewerModel}
        </p>
      )}
      {run.review?.decisionBy && (
        <p className="workflow-target">
          {run.review.decisionBy === "lead" ? "待主管处理" : "待你处理"} ·
          自动处理已停止
        </p>
      )}
      {run.review?.issues[0] && run.review.issues[0] !== run.error && (
        <p className="workflow-error">{run.review.issues[0]}</p>
      )}
      {run.summary && <p className="workflow-summary">{run.summary}</p>}
      {run.error && <p className="workflow-error">{run.error}</p>}
      {run.status === "suspended" && (
        <div className="workflow-decision">
          <input
            className="field-input"
            aria-label="审批意见"
            placeholder="审批意见（选填，Ctrl+Enter 批准）"
            maxLength={4000}
            value={comment}
            disabled={saving}
            onChange={(event) => setComment(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                (event.ctrlKey || event.metaKey) &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void decide(true);
              }
            }}
          />
          <div className="workflow-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={saving}
              onClick={() => void decide(true)}
            >
              批准并继续
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={saving}
              onClick={() => void decide(false)}
            >
              拒绝
            </button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="workflow-error">
          {error}
        </p>
      )}
      {run.taskId && (
        <button
          type="button"
          className="workflow-task-link"
          onClick={() => onOpenTask(run.taskId!)}
        >
          查看关联任务 <Icon name="arrow" size={12} />
        </button>
      )}
      <details className="workflow-details">
        <summary>运行详情</summary>
        <dl>
          <dt>运行 ID</dt>
          <dd>
            <code>{run.id}</code>
          </dd>
        </dl>
      </details>
    </article>
  );
}

interface WorkflowPanelProps {
  room: RoomConfig;
  onOpenTask: (id: string) => void;
}

export function WorkflowPanel({ room, onOpenTask }: WorkflowPanelProps) {
  const [prompt, setPrompt] = useState("");
  const [workerId, setWorkerId] = useState("");
  const [template, setTemplate] = useState<Template>();
  const [requirements, setRequirements] = useState({
    website: templates.website.requirements,
    translation: templates.translation.requirements,
  });
  const instruction = template
    ? "【" +
      templates[template].label +
      "】" +
      prompt.trim() +
      "\n验收要求：" +
      requirements[template].trim()
    : prompt.trim();
  const invalid =
    !prompt.trim() ||
    (template && !requirements[template].trim()) ||
    instruction.length > 64000;
  const [requireApproval, setRequireApproval] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [runs, setRuns] = useState<WorkflowRun[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [availability, setAvailability] = useState<WorkflowAvailability | null>(
    null,
  );
  const [availabilityCheck, setAvailabilityCheck] = useState(0);
  const pendingList = useRef<AbortController | null>(null);

  useEffect(() => {
    const request = new AbortController();
    async function check() {
      try {
        const runtime = await api.getWorkflowAvailability(
          room.id,
          AbortSignal.any([request.signal, AbortSignal.timeout(10000)]),
        );
        if (!request.signal.aborted) setAvailability(runtime);
      } catch (cause) {
        if (!request.signal.aborted) {
          setAvailability({
            available: false,
            reason:
              cause instanceof Error && cause.name === "TimeoutError"
                ? "检查运行时超时，请确认后端服务在线后重试。"
                : errorMessage(cause),
          });
        }
      }
    }
    void check();
    return () => request.abort();
  }, [room.id, availabilityCheck]);

  function recheckAvailability() {
    setAvailability(null);
    setAvailabilityCheck((version) => version + 1);
  }

  const refresh = useCallback(async () => {
    pendingList.current?.abort();
    const request = new AbortController();
    pendingList.current = request;
    try {
      const next = await api.listWorkflows(
        room.id,
        AbortSignal.any([request.signal, AbortSignal.timeout(10000)]),
      );
      if (!request.signal.aborted) {
        setRuns(next);
        setLoadError("");
      }
    } catch (cause) {
      if (!request.signal.aborted) setLoadError(errorMessage(cause));
    }
  }, [room.id]);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await refresh();
      if (!disposed) timer = setTimeout(poll, 5000);
    }
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
      pendingList.current?.abort();
    };
  }, [refresh]);

  function applyRun(run: WorkflowRun) {
    // A list request started before this mutation can still contain the previous status.
    pendingList.current?.abort();
    setRuns((items) =>
      items?.some((item) => item.id === run.id)
        ? items.map((item) => (item.id === run.id ? run : item))
        : [run, ...(items ?? [])],
    );
    setLoadError("");
  }

  async function start(event: FormEvent) {
    event.preventDefault();
    if (creating || invalid || !availability?.available) return;
    setCreating(true);
    setCreateError("");
    try {
      const run = await api.startWorkflow(room.id, {
        prompt: instruction,
        workerId: workerId || undefined,
        requireApproval,
      });
      applyRun(run);
      setPrompt("");
    } catch (cause) {
      setCreateError(errorMessage(cause));
      recheckAvailability();
    } finally {
      setCreating(false);
    }
  }

  const workers = room.agents.filter((agent) => agent.roleType === "worker");
  const roomPolicy = room.approvalPolicy ?? "auto";
  const handleTextareaSubmit = (
    event: React.KeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if (
      event.key === "Enter" &&
      (event.ctrlKey || event.metaKey) &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  };

  return (
    <section className="workflow-panel" aria-label="工作室工作流">
      <form className="workflow-form" onSubmit={start}>
        <h2>
          <Icon name="branch" size={16} /> 新建工作流
        </h2>
        <div
          className="workflow-runtime"
          role="status"
          data-state={availability?.available === false ? "offline" : "normal"}
        >
          <span>
            {availability === null
              ? "正在检查 内置工作流 运行时…"
              : availability.available
                ? "内置工作流 已就绪"
                : availability.reason ||
                  "工作流运行时未就绪，请检查后端的 工作流配置。"}
          </span>
          {availability && (
            <button
              type="button"
              className="workflow-task-link"
              onClick={recheckAvailability}
            >
              重新检查
            </button>
          )}
        </div>
        <div
          className={`workflow-policy-note${roomPolicy === "full_access" ? " is-full-access" : roomPolicy === "ask" ? " is-ask" : ""}`}
        >
          <Icon name="shield" size={12} />
          <span>当前工作区权限：{approvalPolicyLabel(roomPolicy)}</span>
        </div>
        <div
          className="workflow-templates"
          role="group"
          aria-label="工作流模板"
        >
          <button
            type="button"
            disabled={creating}
            aria-pressed={!template}
            onClick={() => {
              setTemplate(undefined);
              setWorkerId("");
            }}
          >
            自定义
          </button>
          {(Object.keys(templates) as Template[]).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={template === key}
              disabled={creating}
              onClick={() => {
                setTemplate(key);
                setWorkerId(suggestWorker(room, key));
              }}
            >
              {templates[key].label}
            </button>
          ))}
        </div>
        <label className="field-label">
          任务目标
          <textarea
            className="field-input"
            required
            maxLength={64000}
            rows={3}
            value={prompt}
            disabled={creating}
            placeholder={
              template ? templates[template].placeholder : "希望团队完成什么？"
            }
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={handleTextareaSubmit}
          />
        </label>
        {template && (
          <label className="field-label">
            验收要求
            <textarea
              className="field-input"
              required
              rows={4}
              value={requirements[template]}
              disabled={creating}
              onChange={(event) =>
                setRequirements({
                  ...requirements,
                  [template]: event.target.value,
                })
              }
              onKeyDown={handleTextareaSubmit}
            />
          </label>
        )}
        {instruction.length > 64000 && (
          <p role="alert" className="workflow-error">
            目标和验收要求合计不能超过 64000 字。
          </p>
        )}
        <label className="field-label">
          执行方式
          <select
            className="field-input"
            value={workerId}
            disabled={creating}
            onChange={(event) => setWorkerId(event.target.value)}
          >
            <option value="">由主管拆单</option>
            {workers.map((agent) => (
              <option key={agent.id} value={agent.id}>
                交给{agent.name} · {agent.title}
              </option>
            ))}
          </select>
        </label>
        {workers.length === 0 && (
          <p className="workflow-hint">
            当前工作区暂无专员，将由主管执行；添加专员后可在此直接指派。
          </p>
        )}
        <label className="workflow-review">
          <input
            type="checkbox"
            checked={requireApproval}
            disabled={creating}
            onChange={(event) => setRequireApproval(event.target.checked)}
          />
          派发前暂停，等待我的审批
        </label>
        {createError && (
          <p role="alert" className="workflow-error">
            {createError}
          </p>
        )}
        <button
          className="btn btn-primary"
          type="submit"
          disabled={creating || invalid || !availability?.available}
        >
          <Icon name="play" size={12} /> {creating ? "正在启动…" : "启动工作流"}
        </button>
      </form>
      <section className="workflow-history" aria-label="运行记录">
        <header>
          <h2>
            运行记录{runs && runs.length > 0 && <small>{runs.length}</small>}
          </h2>
          <button
            type="button"
            className="btn-icon"
            aria-label="刷新运行记录"
            onClick={() => void refresh()}
          >
            <Icon name="refresh" size={14} />
          </button>
        </header>
        {loadError && (
          <p role="alert" className="workflow-error">
            无法读取运行记录 · {loadError}
          </p>
        )}
        {!loadError && !runs?.length && (
          <p className="workflow-empty">
            {runs ? "这个工作室还没有工作流运行记录。" : "正在读取运行记录…"}
          </p>
        )}
        {runs?.map((run) => (
          <WorkflowRunCard
            key={run.id}
            run={run}
            onOpenTask={onOpenTask}
            onResume={async (body) => {
              try {
                applyRun(await api.resumeWorkflow(room.id, run.id, body));
              } catch (error) {
                void refresh();
                throw error;
              }
            }}
          />
        ))}
      </section>
    </section>
  );
}
