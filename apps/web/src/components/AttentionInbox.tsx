import { useEffect, useRef, useState } from "react";
import {
  Bell,
  BellOff,
  Check,
  ChevronRight,
  Inbox,
  Settings2,
  X,
} from "lucide-react";
import {
  ALERT_LABELS,
  type AlertPreferences,
  type ApprovalRequest,
  type OfficeAlert,
  type RoomConfig,
  type TaskRecord,
  EngineStates,
} from "@agent-office/shared";
import type { AlertEntry } from "./officeAlerts";
import { ApprovalCards } from "./ApprovalCards";
import { ReassignButtons } from "./TaskFlow";
import { Button } from "./ui/button";
import "../styles/attentionInbox.css";

type PreferencesProps = {
  prefs: AlertPreferences;
  save: (patch: Partial<AlertPreferences>) => void;
  ready: boolean;
};

function Notifications({ prefs, save, ready }: PreferencesProps) {
  const browser =
    !window.agentOfficeDesktop?.notify && "Notification" in window;
  const [permission, setPermission] = useState(
    browser ? Notification.permission : undefined,
  );
  return (
    <fieldset className="inbox-settings" disabled={!ready}>
      <label>
        <Bell size={17} />
        后台系统通知
        <input
          type="checkbox"
          checked={prefs.enabled}
          onChange={(e) => save({ enabled: e.target.checked })}
        />
      </label>
      {browser &&
        permission !== "granted" &&
        (permission === "denied" ? (
          <p>浏览器已阻止通知。可在此站点的权限设置中允许通知。</p>
        ) : (
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void Notification.requestPermission()
                .then(setPermission)
                .catch(() => setPermission("denied"))
            }
          >
            允许浏览器通知
          </Button>
        ))}
      {!window.agentOfficeDesktop?.notify && !browser && (
        <p>当前浏览器不支持系统通知。</p>
      )}
      <p>仅在窗口处于后台时提醒。通知隐藏任务内容，待处理角标始终更新。</p>
      <div className="inbox-switches">
        {(Object.keys(ALERT_LABELS) as OfficeAlert["kind"][]).map((kind) => (
          <label key={kind}>
            {ALERT_LABELS[kind]}
            <input
              type="checkbox"
              disabled={!prefs.enabled}
              checked={!prefs.muted.includes(kind)}
              onChange={(e) =>
                save({
                  muted: e.target.checked
                    ? prefs.muted.filter((k) => k !== kind)
                    : [...prefs.muted, kind],
                })
              }
            />
          </label>
        ))}
      </div>
      <label>
        <BellOff size={17} />
        定时免打扰
        <input
          type="checkbox"
          disabled={!prefs.enabled}
          checked={prefs.quiet}
          onChange={(e) => save({ quiet: e.target.checked })}
        />
      </label>
      {prefs.quiet && (
        <div className="inbox-times">
          <input
            type="time"
            aria-label="免打扰开始时间"
            value={prefs.from}
            onChange={(e) => save({ from: e.target.value })}
          />
          至
          <input
            type="time"
            aria-label="免打扰结束时间"
            value={prefs.until}
            onChange={(e) => save({ until: e.target.value })}
          />
        </div>
      )}
    </fieldset>
  );
}

interface InboxProps extends PreferencesProps {
  rooms: RoomConfig[];
  engines?: EngineStates;
  onTasksChanged?: () => void;
  approvals: ApprovalRequest[];
  notes: Record<string, string>;
  onNoteChange: (id: string, text: string) => void;
  onResolve: (id: string, decision: "approved" | "rejected") => void;
  items: AlertEntry[];
  onOpen: (task: TaskRecord) => void;
  onClose: () => void;
  focusId?: string;
  settings?: boolean;
}

export function AttentionInbox(props: InboxProps) {
  const { rooms, items, approvals, onClose, onOpen, focusId, prefs, save } =
    props;
  const dialog = useRef<HTMLDialogElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const [settings, setSettings] = useState(!!props.settings);
  const names = new Map(rooms.map((room) => [room.id, room.name]));
  const byId = new Map(approvals.map((a) => [a.id, a]));
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    if (!settings && focusId && target.current) {
      target.current.scrollIntoView({ block: "center" });
      target.current.querySelector("input")?.focus({ preventScroll: true });
    }
  }, [settings, focusId]);
  return (
    <dialog
      className="attention-inbox"
      ref={dialog}
      aria-labelledby="inbox-title"
      onCancel={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="inbox-shell">
        <header>
          <h2 id="inbox-title">{settings ? "通知设置" : "待我处理"}</h2>
          {!settings && <small>{items.length} 项</small>}
          <span style={{ flex: 1 }} />
          <Button
            size="sm"
            variant="ghost"
            title={settings ? "待我处理" : "通知设置"}
            aria-label={settings ? "待我处理" : "通知设置"}
            onClick={() => setSettings(!settings)}
          >
            {settings ? <Inbox size={17} /> : <Settings2 size={17} />}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label="关闭待办"
            onClick={onClose}
          >
            <X size={17} />
          </Button>
        </header>
        <div className="inbox-body">
          {settings ? (
            <Notifications prefs={prefs} save={save} ready={props.ready} />
          ) : items.length ? (
            items.map(({ alert, key, task }) => {
              const approval = alert.approvalId
                ? byId.get(alert.approvalId)
                : undefined;
              const focused = !!focusId && alert.approvalId === focusId;
              return (
                <div
                  key={key}
                  className="inbox-entry"
                  ref={focused ? target : undefined}
                  data-focused={focused}
                >
                  <div className="inbox-meta">
                    <span>{names.get(alert.roomId)}</span>
                    {task && <span>{task.agentName}</span>}
                    <strong>{ALERT_LABELS[alert.kind]}</strong>
                  </div>
                  {approval && (
                    <ApprovalCards
                      roomName={names.get(alert.roomId) ?? ""}
                      preview={false}
                      approvals={[approval]}
                      notes={props.notes}
                      onNoteChange={props.onNoteChange}
                      onResolve={props.onResolve}
                    />
                  )}
                  {task && rooms.find((room) => room.id === task.roomId) && (
                    <ReassignButtons
                      room={rooms.find((room) => room.id === task.roomId)!}
                      task={task}
                      engines={props.engines}
                      onChanged={props.onTasksChanged}
                    />
                  )}
                  {task && (
                    <div className="inbox-task">
                      <button type="button" onClick={() => onOpen(task)}>
                        <span>{task.prompt}</span>
                        <ChevronRight size={16} aria-hidden="true" />
                      </button>
                      {alert.kind !== "interrupted" && (
                        <Button
                          size="sm"
                          variant="ghost"
                          title="标为已读"
                          aria-label="标为已读"
                          onClick={() =>
                            save({ acknowledged: [...prefs.acknowledged, key] })
                          }
                        >
                          <Check size={15} />
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          ) : (
            <div className="inbox-empty">
              <Inbox size={28} />
              <strong>暂无待处理事项</strong>
              <span>所有工作区的审批和需要处理的任务会显示在这里。</span>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
