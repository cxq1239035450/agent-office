import { useEffect, useRef, useState } from "react";
import type { CliProvider, TaskRecord } from "@agent-office/shared";
import type { HealthResponse } from "../api/client";
import { ENGINE_IDS, ENGINE_LABELS } from "../engines";
import { Icon } from "./Icon";
import "../styles/engineDiagnostics.css";

interface Props {
  provider: CliProvider;
  health: HealthResponse | null;
  healthFailed: boolean;
  tasks: TaskRecord[];
  preview: boolean;
  onSelect: (provider: CliProvider) => void;
  onRefresh: () => Promise<boolean>;
  onClose: () => void;
}

export function describeProbe(
  provider: CliProvider,
  health: HealthResponse | null,
  failed: boolean,
) {
  if (failed) return { tone: "is-off", label: "后端连接失败" };
  if (!health) return { tone: "is-off", label: "正在检测" };
  const probe = health.providers[provider];
  if (!probe) return { tone: "is-off", label: "后端未返回此引擎" };
  switch (probe.diagnostic) {
    case "login_required":
      return { tone: "is-attention", label: "需要登录" };
    case "models_unverified":
      return { tone: "is-attention", label: "模型列表未验证" };
    case "incompatible":
      return { tone: "is-off", label: "CLI 版本不兼容" };
    case "timeout":
      return { tone: "is-off", label: "检测超时" };
    case "error":
      return { tone: "is-off", label: "检测失败" };
    default:
      return probe.available
        ? { tone: "is-ready", label: "已检测到 CLI" }
        : { tone: "is-off", label: "CLI 不可用" };
  }
}

function localTime(iso?: string) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return "暂无记录";
  return new Date(iso).toLocaleString("zh-CN", { hour12: false });
}

function latestResults(tasks: TaskRecord[], provider: CliProvider) {
  let success = "",
    failure = "",
    failureType = "";
  for (const task of tasks) {
    if (task.provider !== provider) continue;
    const time = task.completedAt ?? task.heartbeatAt;
    if (task.status === "completed" && time > success) success = time;
    if (
      (task.status === "failed" || task.status === "stalled") &&
      time > failure
    ) {
      failure = time;
      const error = task.error ?? "";
      // Task errors can contain the entire CLI command and credentials. Only report a category.
      failureType =
        task.status === "stalled"
          ? "执行停滞"
          : /尚未登录|登录已失效|authentication required|not logged in/i.test(
                error,
              )
            ? "登录异常"
            : /超时|timeout|timed out/i.test(error)
              ? "超时"
              : /网络|ECONNRESET|ENOTFOUND/i.test(error)
                ? "网络异常"
                : "执行失败";
    }
  }
  return { success, failure, failureType };
}

export function EngineDiagnostics({
  provider,
  health,
  healthFailed,
  tasks,
  preview,
  onSelect,
  onRefresh,
  onClose,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  const state = describeProbe(provider, health, healthFailed);
  const probe = !healthFailed ? health?.providers[provider] : undefined;
  const models = probe?.models ?? [];
  const fallback =
    provider === "antigravity" &&
    (!probe?.available || probe.diagnostic === "models_unverified");
  const source =
    provider === "claude"
      ? "Claude Code 模型别名"
      : fallback
        ? "本地预设"
        : provider === "codex"
          ? "本地配置与预设"
          : "本机 CLI";
  const recent = latestResults(preview ? [] : tasks, provider);
  const hint = healthFailed
    ? "请确认 Agent Office 后端正在运行，然后重新检测。"
    : health && !probe
      ? "当前后端没有提供此引擎的状态，请检查后端版本并重启。"
      : probe?.diagnostic
        ? probe.reason
        : undefined;

  async function refresh() {
    if (preview || refreshing) return;
    setRefreshing(true);
    const ok = await onRefresh().catch(() => false);
    setMessage(ok ? "已更新检测结果" : "重新检测失败，请检查后端连接");
    setRefreshing(false);
  }

  return (
    <dialog
      ref={dialog}
      className="engine-diagnostics"
      aria-labelledby="engine-diagnostics-title"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
    >
      <div className="engine-diagnostics-body">
        <div className="engine-diagnostics-heading">
          <h2 id="engine-diagnostics-title">引擎诊断</h2>
          <button
            type="button"
            className="btn-icon"
            aria-label="关闭引擎诊断"
            onClick={() => dialog.current?.close()}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
        <div
          className="engine-diagnostics-switch"
          role="group"
          aria-label="选择引擎"
        >
          {ENGINE_IDS.map((id) => (
            <button
              type="button"
              key={id}
              aria-pressed={id === provider}
              onClick={() => onSelect(id)}
            >
              {ENGINE_LABELS[id]}
            </button>
          ))}
        </div>
        <div className="engine-diagnostics-status">
          <span className={"engine-chip " + state.tone}>
            <i />
            {state.label}
          </span>
          {probe?.version && <span>版本 {probe.version}</span>}
          {probe?.checkedAt && <span>检测于 {localTime(probe.checkedAt)}</span>}
        </div>
        {hint && <p className="engine-diagnostics-hint">{hint}</p>}
        <dl>
          <dt>登录状态</dt>
          <dd>
            {probe?.diagnostic === "login_required" ? "需要登录" : "未验证"}
          </dd>
          <dt>默认模型</dt>
          <dd>
            {probe?.defaultModel ||
              (probe?.available ? "跟随 CLI 设置" : "未知")}
          </dd>
          <dt>模型目录</dt>
          <dd>
            {models.length === 0 ? (
              "暂未获取"
            ) : (
              <details key={provider}>
                <summary>
                  {models.length} 个模型 · {source}
                </summary>
                <ul>
                  {models.map(({ id, label }) => (
                    <li key={id}>{label || id}</li>
                  ))}
                </ul>
              </details>
            )}
          </dd>
          <dt>最近成功</dt>
          <dd>{localTime(recent.success)}</dd>
          <dt>最近失败</dt>
          <dd>
            {localTime(recent.failure)}
            {recent.failure && " · " + recent.failureType}
          </dd>
        </dl>
        <p>
          {preview
            ? "只读预览中不执行检测，也不展示任务记录。"
            : "检测只读取 CLI 版本和模型目录，不发送任务。执行记录来自所有工作室，任务执行成功不代表复查通过。"}
        </p>
        <div className="engine-diagnostics-footer">
          <span role="status">{refreshing ? "正在检测…" : message}</span>
          <button
            className="btn btn-primary"
            type="button"
            disabled={refreshing || preview}
            onClick={refresh}
          >
            <Icon name="refresh" size={14} />
            重新检测全部引擎
          </button>
        </div>
      </div>
    </dialog>
  );
}
