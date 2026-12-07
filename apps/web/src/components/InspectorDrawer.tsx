import type { ReactNode } from "react";
import type {
  AgentRuntimeState,
  OfficeEvent,
  RoomConfig,
  TaskRecord,
} from "@agent-office/shared";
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
  /** 当前工作区的实时事件，供任务动态页使用。 */
  roomEvents: OfficeEvent[];
  /** 全局最近事件，文件与日志页自行按工作区过滤。 */
  recentEvents: OfficeEvent[];
  tasksLoading: boolean;
  tasksError: string;
  agentStates: Record<string, AgentRuntimeState>;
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

/**
 * 右侧详情抽屉。预览模式只开放任务动态页，其余页签会访问真实后端因此禁用。
 * 收起时同时设置 aria-hidden 与 inert，防止键盘焦点落入不可见区域。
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
  roomEvents,
  recentEvents,
  tasksLoading,
  tasksError,
  agentStates,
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
                events={roomEvents}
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
              <AgentFeedbackPanel
                room={room}
                tasks={tasks}
                agentStates={agentStates}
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
                events={recentEvents}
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
