import { create } from 'zustand';
import type {
  OfficeSnapshot,
  AgentRuntimeState,
  CliProvider,
  OfficeEvent,
  ProviderAvailability,
  RoomConfig,
} from '@agent-office/shared';

interface OfficeStore {
  applySnapshot: (snapshot: OfficeSnapshot) => void;
  rooms: RoomConfig[];
  selectedRoomId: string | null;
  selectedAgentId: string | null;
  agentStates: Record<string, AgentRuntimeState>;
  recentEvents: OfficeEvent[];
  providerCatalog: Partial<Record<CliProvider, ProviderAvailability>>;
  setProviderCatalog: (
    catalog: Partial<Record<CliProvider, ProviderAvailability>>,
  ) => void;
  setRooms: (rooms: RoomConfig[]) => void;
  upsertRoom: (room: RoomConfig) => void;
  removeRoomLocal: (roomId: string) => void;
  selectRoom: (roomId: string | null) => void;
  selectAgent: (roomId: string, agentId: string | null) => void;
  pushEvent: (event: OfficeEvent) => void;
}

/**
 * Global client-side reactive store (Zustand) holding registered workspace rooms,
 * active room/member selection, per-agent live runtime statuses, and recent WebSocket events.
 */
export const useOfficeStore = create<OfficeStore>((set) => ({
  applySnapshot: (snapshot) =>
    set((state) => {
      const mergedAgentStates: Record<string, AgentRuntimeState> = {};
      for (const [key, nextState] of Object.entries(snapshot.agentStates)) {
        const prev = state.agentStates[key];
        const nextIsActive =
          nextState.status !== 'idle' && nextState.status !== 'error';
        const prevSameActiveTask =
          Boolean(prev) &&
          prev.status !== 'idle' &&
          prev.status !== 'error' &&
          (!nextState.taskId || !prev.taskId || prev.taskId === nextState.taskId);

        if (nextIsActive && prevSameActiveTask && prev) {
          mergedAgentStates[key] = {
            ...nextState,
            status:
              nextState.status === 'waiting_approval'
                ? 'waiting_approval'
                : prev.status,
            bubbleText: nextState.bubbleText ?? prev.bubbleText,
          };
        } else {
          mergedAgentStates[key] = nextState;
        }
      }

      return {
        rooms: snapshot.rooms,
        agentStates: mergedAgentStates,
        selectedRoomId: snapshot.rooms.some(
          (r) => r.id === state.selectedRoomId,
        )
          ? state.selectedRoomId
          : (snapshot.rooms[0]?.id ?? null),
        selectedAgentId: snapshot.rooms.some(
          (r) =>
            r.id === state.selectedRoomId &&
            r.agents.some((a) => a.id === state.selectedAgentId),
        )
          ? state.selectedAgentId
          : null,
      };
    }),
  rooms: [],
  selectedRoomId: null,
  selectedAgentId: null,
  agentStates: {},
  recentEvents: [],
  providerCatalog: {},
  setProviderCatalog: (providerCatalog) => set({ providerCatalog }),
  setRooms: (rooms) =>
    set((state) => {
      const stillExists = rooms.some((r) => r.id === state.selectedRoomId);
      return {
        rooms,
        selectedRoomId: stillExists ? state.selectedRoomId : (rooms[0]?.id ?? null),
      };
    }),
  upsertRoom: (room) =>
    set((state) => {
      const exists = state.rooms.some((r) => r.id === room.id);
      return {
        rooms: exists
          ? state.rooms.map((r) => (r.id === room.id ? room : r))
          : [...state.rooms, room],
      };
    }),
  removeRoomLocal: (roomId) =>
    set((state) => {
      const nextRooms = state.rooms.filter((r) => r.id !== roomId);
      return {
        rooms: nextRooms,
        selectedRoomId:
          state.selectedRoomId === roomId
            ? (nextRooms[0]?.id ?? null)
            : state.selectedRoomId,
        selectedAgentId:
          state.selectedRoomId === roomId ? null : state.selectedAgentId,
      };
    }),
  selectRoom: (selectedRoomId) =>
    set({ selectedRoomId, selectedAgentId: null }),
  selectAgent: (roomId, agentId) =>
    set({ selectedRoomId: roomId, selectedAgentId: agentId }),
  pushEvent: (event) =>
    set((state) => {
      const key = `${event.roomId}:${event.agentId}`;
      const head = state.recentEvents[0];
      // Coalesce consecutive identical status + bubble frames to prevent timeline spam
      const isDuplicateHead =
        head &&
        head.roomId === event.roomId &&
        head.agentId === event.agentId &&
        head.taskId === event.taskId &&
        head.status === event.status &&
        (head.bubbleText ?? '') === (event.bubbleText ?? '');

      const nextRecent = isDuplicateHead
        ? [event, ...state.recentEvents.slice(1)]
        : [event, ...state.recentEvents].slice(0, 80);

      return {
        agentStates: {
          ...state.agentStates,
          [key]: {
            roomId: event.roomId,
            agentId: event.agentId,
            status: event.status,
            taskId: event.taskId,
            approvalId: event.approvalId,
            bubbleText: event.bubbleText,
            worktreeBranch: event.worktreeBranch,
            lastUpdated: event.timestamp,
          },
        },
        recentEvents: nextRecent,
      };
    }),
}));
