import type { ReactNode } from "react";
import type { RoomConfig, TaskRecord } from "@agent-office/shared";
import { useOfficeStore } from "../store/officeStore";
import { AgentFeedbackPanel } from "./AgentFeedbackPanel";
import { FilesLogsTab } from "./FilesLogsTab";
import { Icon } from "./Icon";
import { StudioTaskPanel } from "./StudioTaskPanel";
import { WorkflowPanel } from "./WorkflowPanel";

export type InspectorTab = "overview" | "feedback" | "workflows" | "files";

const TAB_LABELS: Array<{ key: InspectorTab; label: string }> = [
  { key: "overview", label: "任务动态" },
  { key: "feedback", label: "员工反馈" },
  { key: "workflows", label: "工作流" },
  { key: "files", label: "文件与日志" },
];

interface Props {
  collapsed: boolean;
  onCollapse: () => void;
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  roomId: string | null;
  room: RoomConfig | null;
  preview: boolean;
  /** 已按当前工作区过滤并按创建时间倒序排列。 */
  tasks: TaskRecord[];
  tasksLoading: boolean;
  tasksError: string;
  selectedAgentId: string | undefined;
  /** 渲染在任务动态页顶部的审批区。 */
  approvals: ReactNode;
  onRefreshTasks: () => void;
  onRefreshRoom: () => Promise<void>;
  onRemoveRoom: (roomId: string) => Promise<void>;
  onSelectAgent: (agentId: string) => void;
  onOpenTaskDetail: (taskId: string) => void;
  onOpenFilePreview: (path: string) => void;
  onInspectDiff: (taskId: string) => void;
  onMergeWorktree: (taskId: string) => Promise<void>;
  onRollbackMerge: (taskId: string) => Promise<void>;
  onCreate: () => void;
}

/** Only the mounted feedback tab subscribes to every seat's live status. */
function FeedbackTab(
  props: Omit<Parameters<typeof AgentFeedbackPanel>[0], "agentStates">,
) {
  const agentStates = useOfficeStore((state) => state.agentStates);
  return <AgentFeedbackPanel {...props} agentStates={agentStates} />;
}

/**
 * 右侧详情抽屉。预览模式只开放任务动态页，其余页签会访问真实后端因此禁用。
 * 收起时同时设置 aria-hidden 与 inert，防止键盘焦点落入不可见区域。
 * 各页签自行订阅实时事件，避免事件流让 App 壳层整体重渲染。
 */
export function InspectorDrawer({
  collapsed,
  onCollapse,
  tab,
  onTabChange,
  roomId,
  room,
  preview,
  tasks,
  tasksLoading,
  tasksError,
  selectedAgentId,
  approvals,
  onRefreshTasks,
  onRefreshRoom,
  onRemoveRoom,
  onSelectAgent,
  onOpenTaskDetail,
  onOpenFilePreview,
  onInspectDiff,
  onMergeWorktree,
  onRollbackMerge,
  onCreate,
}: Props) {
  return (
    <aside
      className="inspector-drawer studio-inspector"
      aria-label="工作区详情"
      aria-hidden={collapsed}
      inert={collapsed}
    >
      <div className="studio-inspector-nav">
        <div role="group" aria-label="详情面板">
          {TAB_LABELS.map(({ key, label }) => (
            <button
              key={key}
              aria-pressed={tab === key}
              disabled={key !== "overview" && (!room || preview)}
              onClick={() => onTabChange(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          className="btn-icon"
          aria-label="收起任务面板"
          onClick={onCollapse}
        >
          <Icon name="chevron-right" size={16} />
        </button>
      </div>
      <div className="drawer-body" key={`${roomId}:${tab}`}>
        {room ? (
          <>
            {tab === "overview" && (
              <StudioTaskPanel
                room={room}
                tasks={tasks}
                loading={tasksLoading}
                error={tasksError}
                preview={preview}
                onRetry={onRefreshTasks}
                onTasks={() => onTabChange("files")}
                onAgent={onSelectAgent}
                onInspectDiff={onInspectDiff}
                onMergeWorktree={onMergeWorktree}
                onRollbackMerge={onRollbackMerge}
                onOpenTaskDetail={onOpenTaskDetail}
              >
                {approvals}
              </StudioTaskPanel>
            )}
            {!preview && tab === "feedback" && (
              <FeedbackTab
                room={room}
                tasks={tasks}
                selectedAgentId={selectedAgentId}
                onSelectAgent={onSelectAgent}
                onOpenTaskDetail={onOpenTaskDetail}
              />
            )}
            {!preview && tab === "workflows" && (
              <WorkflowPanel room={room} onOpenTask={onOpenTaskDetail} />
            )}
            {!preview && tab === "files" && (
              <FilesLogsTab
                room={room}
                tasks={tasks}
                onRefreshTasks={onRefreshTasks}
                onRefreshRoom={onRefreshRoom}
                onRemoveRoom={onRemoveRoom}
                onOpenFilePreview={onOpenFilePreview}
                onInspectDiff={onInspectDiff}
                onMergeWorktree={onMergeWorktree}
                onRollbackMerge={onRollbackMerge}
                onOpenTaskDetail={onOpenTaskDetail}
              />
            )}
          </>
        ) : (
          <div className="studio-panel-empty">
            <Icon name="team" size={32} />
            <h2>团队任务</h2>
            <button className="btn" onClick={onCreate}>
              新建工作区
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
