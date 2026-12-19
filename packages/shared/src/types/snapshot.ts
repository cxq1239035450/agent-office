import type { RoomConfig } from './workspace.js';
import type { TaskRecord, ApprovalRequest } from './runtime.js';
import type { AgentRuntimeState } from './events.js';
/** Consistent persisted state captured in a single server turn; revision is scoped to serverId. */
export interface OfficeSnapshot {
  serverId: string;
  revision: number;
  rooms: RoomConfig[];
  tasks: TaskRecord[];
  approvals: ApprovalRequest[];
  agentStates: Record<string, AgentRuntimeState>;
}
