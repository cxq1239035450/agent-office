import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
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
  /** Replaces the client-only preview seats; pass an empty list to clear them. */
  setDemoStates: (states: AgentRuntimeState[]) => void;
}

const DEMO_PREFIX = 'preview-';
const isDemoKey = (key: string) => key.startsWith(DEMO_PREFIX);

/**
 * Keeps the previous object for rooms whose content is unchanged so memoized scene components
 * (which receive `room` by reference) skip re-rendering when a poll returns identical data.
 */
function reuseRooms(prev: RoomConfig[], next: RoomConfig[]): RoomConfig[] {
  const byId = new Map(prev.map((room) => [room.id, room]));
  let changed = prev.length !== next.length;
  const merged = next.map((room, index) => {
    const old = byId.get(room.id);
    if (old && JSON.stringify(old) === JSON.stringify(room)) {
      if (prev[index] !== old) changed = true;
      return old;
    }
    changed = true;
    return room;
  });
  return changed ? merged : prev;
}

function sameRuntime(a: AgentRuntimeState, b: AgentRuntimeState): boolean {
  return (
    a.roomId === b.roomId &&
    a.agentId === b.agentId &&
    a.status === b.status &&
    a.taskId === b.taskId &&
    a.approvalId === b.approvalId &&
    a.bubbleText === b.bubbleText &&
    a.worktreeBranch === b.worktreeBranch &&
    a.lastUpdated === b.lastUpdated
  );
}

/** Per-seat components select `agentStates[key]`, so unchanged entries must keep their identity. */
function reuseAgentStates(
  prev: Record<string, AgentRuntimeState>,
  next: Record<string, AgentRuntimeState>,
): Record<string, AgentRuntimeState> {
  const nextKeys = Object.keys(next);
  let changed = nextKeys.length !== Object.keys(prev).length;
  const merged: Record<string, AgentRuntimeState> = {};
  for (const key of nextKeys) {
    const old = prev[key];
    if (old && sameRuntime(old, next[key])) merged[key] = old;
    else {
      merged[key] = next[key];
      changed = true;
    }
  }
  return changed ? merged : prev;
}

/**
 * Global client-side reactive store (Zustand) holding registered workspace rooms,
 * active room/member selection, per-agent live runtime statuses, and recent WebSocket events.
 */
export const useOfficeStore = create<OfficeStore>((set) => ({
  applySnapshot: (snapshot) =>
    set((state) => {
      // A snapshot taken before a live WS frame must not regress an in-flight seat's status.
      const mergedAgentStates: Record<string, AgentRuntimeState> = {};
      // Preview seats never come from the server, so a snapshot must not wipe them.
      for (const [key, demo] of Object.entries(state.agentStates)) {
        if (isDemoKey(key)) mergedAgentStates[key] = demo;
      }
      for (const [key, nextState] of Object.entries(snapshot.agentStates)) {
        const prev = state.agentStates[key];
        const nextIsActive =
          nextState.status !== 'idle' && nextState.status !== 'error';
        const prevSameActiveTask =
          Boolean(prev) &&
          prev.status !== 'idle' &&
          prev.status !== 'queued' &&
          prev.status !== 'error' &&
          prev.taskId === nextState.taskId &&
          prev.status !== 'waiting_approval' &&
          prev.status !== 'delegating' &&
          nextState.status === 'thinking';

        if (nextIsActive && prevSameActiveTask && prev) {
          mergedAgentStates[key] = {
            ...nextState,
            status: prev.status,
            bubbleText: nextState.bubbleText ?? prev.bubbleText,
          };
        } else {
          mergedAgentStates[key] = nextState;
        }
      }

      return {
        rooms: reuseRooms(state.rooms, snapshot.rooms),
        agentStates: reuseAgentStates(state.agentStates, mergedAgentStates),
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
        rooms: reuseRooms(state.rooms, rooms),
        selectedRoomId: stillExists
          ? state.selectedRoomId
          : (rooms[0]?.id ?? null),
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
  setDemoStates: (states) =>
    set((state) => {
      const next: Record<string, AgentRuntimeState> = {};
      for (const [key, value] of Object.entries(state.agentStates)) {
        if (!isDemoKey(key)) next[key] = value;
      }
      for (const demo of states) next[`${demo.roomId}:${demo.agentId}`] = demo;
      return { agentStates: reuseAgentStates(state.agentStates, next) };
    }),
}));

const NO_EVENTS: OfficeEvent[] = [];

/** Subscribes to one room's events only, so frames for other rooms do not re-render the caller. */
export function useRoomEvents(roomId: string | null): OfficeEvent[] {
  return useOfficeStore(
    useShallow((state) =>
      roomId
        ? state.recentEvents.filter((e) => e.roomId === roomId)
        : NO_EVENTS,
    ),
  );
}

/** Live runtime state of one seat; `undefined` key (no seat) never subscribes to a real entry. */
export function useAgentRuntime(
  roomId: string | undefined,
  agentId: string | undefined,
) {
  return useOfficeStore((state) =>
    roomId && agentId ? state.agentStates[`${roomId}:${agentId}`] : undefined,
  );
}
