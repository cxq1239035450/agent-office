import { lazy, Suspense, type ReactNode } from "react";
import type { RoomConfig, TaskRecord } from "@agent-office/shared";
import { useOfficeStore } from "../store/officeStore";
import { Icon, type IconName } from "./Icon";
import { StudioTaskPanel } from "./StudioTaskPanel";
import { Button } from "./ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import "../styles/inspector.css";

const AgentFeedbackPanel = lazy(() =>
  import("./AgentFeedbackPanel").then(({ AgentFeedbackPanel }) => ({ default: AgentFeedbackPanel })),
);
const FilesLogsTab = lazy(() =>
  import("./FilesLogsTab").then(({ FilesLogsTab }) => ({ default: FilesLogsTab })),
);
const WorkflowPanel = lazy(() =>
  import("./WorkflowPanel").then(({ WorkflowPanel }) => ({ default: WorkflowPanel })),
);

export type InspectorTab = "overview" | "feedback" | "workflows" | "files";

const TAB_LABELS: Array<{
  key: InspectorTab;
  label: string;
  shortLabel?: string;
  icon: IconName;
}> = [
  { key: "overview", label: "任务动态", shortLabel: "任务", icon: "clock" },
  { key: "feedback", label: "员工反馈", shortLabel: "反馈", icon: "team" },
  { key: "workflows", label: "工作流", icon: "branch" },
  { key: "files", label: "文件与日志", shortLabel: "文件日志", icon: "folder" },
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
  const activeTab = room && !preview ? tab : "overview";
  return (
    <aside
      className="inspector-drawer studio-inspector"
      aria-label="工作区详情"
      aria-hidden={collapsed}
      inert={collapsed}
    >
      <Tabs
        value={activeTab}
        onValueChange={(value) => onTabChange(value as InspectorTab)}
        className="min-h-0 flex-1 gap-0"
      >
        <div className="studio-inspector-nav">
          <TabsList aria-label="详情面板">
            {TAB_LABELS.map(({ key, label, shortLabel, icon }) => (
              <TabsTrigger
                key={key}
                value={key}
                title={label}
                aria-label={label}
                disabled={key !== "overview" && (!room || preview)}
              >
                <Icon name={icon} size={14} />
                {shortLabel ?? label}
              </TabsTrigger>
            ))}
          </TabsList>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            aria-label="收起任务面板"
            title="收起任务面板"
            onClick={onCollapse}
          >
            <Icon name="chevron-right" size={16} />
          </Button>
        </div>
        <TabsContent className="drawer-body" value="overview" key={roomId}>
          {room ? (
            <StudioTaskPanel
              room={room}
              tasks={tasks}
              selectedAgentId={selectedAgentId}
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
          ) : (
            <div className="studio-panel-empty">
              <Icon name="team" size={32} />
              <h2>团队任务</h2>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={preview}
                onClick={onCreate}
              >
                新建工作区
              </Button>
            </div>
          )}
        </TabsContent>
        {room && !preview && (
          <Suspense fallback={<div className="studio-panel-empty" role="status">正在加载面板…</div>}>
            <TabsContent
              className="drawer-body"
              value="feedback"
              key={`${roomId}:feedback`}
            >
              <FeedbackTab
                room={room}
                tasks={tasks}
                selectedAgentId={selectedAgentId}
                onSelectAgent={onSelectAgent}
                onOpenTaskDetail={onOpenTaskDetail}
                onInspectDiff={onInspectDiff}
              />
            </TabsContent>
            <TabsContent
              className="drawer-body"
              value="workflows"
              key={`${roomId}:workflows`}
            >
              <WorkflowPanel room={room} onOpenTask={onOpenTaskDetail} />
            </TabsContent>
            <TabsContent
              className="drawer-body"
              value="files"
              key={`${roomId}:files`}
            >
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
            </TabsContent>
          </Suspense>
        )}
      </Tabs>
    </aside>
  );
}
