import { lazy, Suspense } from "react";
import type {
  ApprovalRequest,
  LanAccessStatus,
  RoomConfig,
  TaskRecord,
  EngineStates,
} from "@agent-office/shared";
import type { LanClientState } from "../hooks/useLanSession";
import type { useOfficeAlerts } from "../hooks/useOfficeAlerts";
import type { useOfficeConnection } from "../hooks/useOfficeConnection";
import type { OfficeModalsState } from "../hooks/useOfficeModals";
import type { useWorktreeActions } from "../hooks/useWorktreeActions";
import { AttentionInbox } from "./AttentionInbox";
import { ErrorBoundary } from "./ErrorBoundary";

const AgentConfigModal = lazy(() =>
  import("./AgentConfigModal").then((m) => ({
    default: m.AgentConfigModal,
  })),
);
const TaskDetailModal = lazy(() =>
  import("./TaskDetailModal").then((m) => ({
    default: m.TaskDetailModal,
  })),
);
const CodePreviewModal = lazy(() =>
  import("./CodePreviewModal").then((m) => ({
    default: m.CodePreviewModal,
  })),
);
const AbilityCenter = lazy(() =>
  import("./AbilityCenter").then((m) => ({
    default: m.AbilityCenter,
  })),
);
const LanPairingModal = lazy(() =>
  import("./LanPairingModal").then((m) => ({
    default: m.LanPairingModal,
  })),
);

interface Props {
  modals: OfficeModalsState;
  preview: boolean;
  lan: LanClientState;
  lanStatus: LanAccessStatus | null;
  onLanStatusChange: (status: LanAccessStatus | null) => void;
  rooms: RoomConfig[];
  room: RoomConfig | null;
  health: ReturnType<typeof useOfficeConnection>["health"];
  /** Every task in the snapshot; the diff dialog may show one from another room. */
  tasks: TaskRecord[];
  roomTasks: TaskRecord[];
  taskRevision: number;
  alerts: ReturnType<typeof useOfficeAlerts>;
  approvals: ApprovalRequest[];
  approvalNotes: Record<string, string>;
  onApprovalNoteChange: (id: string, note: string) => void;
  onResolveApproval: (id: string, decision: "approved" | "rejected") => void;
  worktree: ReturnType<typeof useWorktreeActions>;
  onOpenTask: (task: TaskRecord) => void;
  onSelectAgent: (roomId: string, agentId: string) => void;
  onRefreshRoom: () => Promise<void>;
  onTasksChanged: () => void;
  engines?: EngineStates;
}

/**
 * Dialogs shared by the desktop shell and the mobile controller. Each has its own error boundary:
 * a dialog that fails to render closes with a notice and leaves the page underneath usable.
 */
export function OfficeModals({
  modals,
  preview,
  lan,
  lanStatus,
  onLanStatusChange,
  rooms,
  room,
  health,
  tasks,
  roomTasks,
  taskRevision,
  alerts,
  approvals,
  approvalNotes,
  onApprovalNoteChange,
  onResolveApproval,
  worktree,
  onOpenTask,
  onSelectAgent,
  onRefreshRoom,
  onTasksChanged,
  engines,
}: Props) {
  const { inbox, member, capabilityPage, detailTaskId, returnAgentId } = modals;
  const { diffModal, fileModal } = worktree;
  return (
    <Suspense fallback={null}>
      {!preview && inbox && (
        <ErrorBoundary
          label="待处理事项"
          variant="toast"
          onReset={() => modals.setInbox(null)}
        >
          <AttentionInbox
            key={inbox.focusId ?? (inbox.settings ? "settings" : "inbox")}
            {...alerts}
            {...inbox}
            rooms={rooms}
            engines={engines}
            onTasksChanged={onTasksChanged}
            approvals={approvals}
            notes={approvalNotes}
            onNoteChange={onApprovalNoteChange}
            onResolve={onResolveApproval}
            onClose={() => modals.setInbox(null)}
            onOpen={(task) => {
              modals.setInbox(null);
              onOpenTask(task);
            }}
          />
        </ErrorBoundary>
      )}
      {!preview && !lan.isLanClient && modals.showLan && (
        <ErrorBoundary
          label="手机连接"
          variant="toast"
          onReset={() => modals.setShowLan(false)}
        >
          <LanPairingModal
            open={modals.showLan}
            status={lanStatus}
            onStatusChange={onLanStatusChange}
            onOpenMobilePreview={() => lan.setMobileView(true)}
            onClose={() => modals.setShowLan(false)}
          />
        </ErrorBoundary>
      )}
      {member && room && !preview && (
        <ErrorBoundary
          label="成员设置"
          variant="toast"
          onReset={() => modals.setMember(null)}
        >
          <AgentConfigModal
            room={room}
            health={health}
            initialAgentId={member.agentId}
            initialSeatNumber={member.seatNumber}
            initialTab={member.tab}
            onClose={() => modals.setMember(null)}
            onRefreshRoom={onRefreshRoom}
            onSelectCreatedAgent={(createdId) =>
              onSelectAgent(room.id, createdId)
            }
            onOpenGlobalLibrary={(p, returnId) => {
              modals.setMember(null);
              modals.setReturnAgentId(returnId);
              modals.setCapabilityPage(p);
            }}
          />
        </ErrorBoundary>
      )}
      {detailTaskId && room && !preview && (
        <ErrorBoundary
          label="任务详情"
          variant="toast"
          resetKey={detailTaskId}
          onReset={() => modals.setDetailTaskId(null)}
        >
          <TaskDetailModal
            key={detailTaskId}
            room={room}
            taskId={detailTaskId}
            refreshKey={taskRevision}
            tasks={roomTasks}
            onConfigure={(id) =>
              modals.setMember({
                agentId:
                  room.agents.find((agent) => agent.id === id)?.id ?? null,
                tab: "profile",
              })
            }
            onOpen={modals.setDetailTaskId}
            onTasksChanged={onTasksChanged}
            onClose={() => modals.setDetailTaskId(null)}
            onInspectDiff={worktree.inspectDiff}
            onMergeWorktree={worktree.mergeWorktree}
            onRollbackMerge={worktree.rollbackMerge}
          />
        </ErrorBoundary>
      )}
      {fileModal && (
        <ErrorBoundary
          label="文件预览"
          variant="toast"
          resetKey={fileModal.path}
          onReset={worktree.closeFileModal}
        >
          <CodePreviewModal
            mode="file"
            title={`文件预览 · ${fileModal.path.split("/").pop() ?? fileModal.path}`}
            preview={fileModal.preview}
            loading={fileModal.loading}
            error={fileModal.error}
            onClose={worktree.closeFileModal}
          />
        </ErrorBoundary>
      )}
      {diffModal && (
        <ErrorBoundary
          label="变更预览"
          variant="toast"
          resetKey={diffModal.taskId}
          onReset={worktree.closeDiffModal}
        >
          <CodePreviewModal
            mode="diff"
            task={tasks.find((t) => t.id === diffModal.taskId)}
            title={`隔离分支变更预览 (${diffModal.taskId.slice(0, 8)})`}
            diff={diffModal.diff}
            loading={diffModal.loading}
            merged={diffModal.merged}
            error={diffModal.error}
            onMerge={() => worktree.mergeWorktree(diffModal.taskId)}
            onRework={(comments) =>
              worktree.reworkWithComments(diffModal.taskId, comments)
            }
            onClose={worktree.closeDiffModal}
          />
        </ErrorBoundary>
      )}
      {capabilityPage && room && !preview && (
        <ErrorBoundary
          label="公共能力库"
          variant="toast"
          onReset={() => {
            modals.setCapabilityPage(null);
            modals.setReturnAgentId(null);
          }}
        >
          <AbilityCenter
            key={room.id}
            room={room}
            initialPage={capabilityPage}
            returnLabel={returnAgentId ? "返回成员工作台" : "返回工作室"}
            onClose={() => {
              modals.setCapabilityPage(null);
              if (returnAgentId) {
                modals.setReturnAgentId(null);
                modals.setMember({ agentId: returnAgentId, tab: "abilities" });
              }
            }}
            onRefresh={onRefreshRoom}
            onOpenMember={(id) => {
              modals.setCapabilityPage(null);
              modals.setReturnAgentId(null);
              modals.setMember({ agentId: id, tab: "abilities" });
            }}
          />
        </ErrorBoundary>
      )}
    </Suspense>
  );
}
