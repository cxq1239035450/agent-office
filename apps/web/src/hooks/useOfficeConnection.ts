import { useEffect, useRef, useState } from 'react';
import type { OfficeEvent, OfficeSnapshot } from '@agent-office/shared';
import { loadOfficeState } from '../api/loadOfficeState';
import {
  api,
  ensureSessionToken,
  setClientSessionToken,
  type HealthResponse,
} from '../api/client';
import { useOfficeStore } from '../store/officeStore';

/** WebSocket frames already push invalidations, so polling while connected is only a safety net. */
const POLL_CONNECTED_MS = 30_000;
const POLL_DISCONNECTED_MS = 5_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/**
 * Room edits do not bump the server store revision, so identical content is detected with the
 * same key the server uses for its snapshot cache.
 */
function snapshotKey(snapshot: OfficeSnapshot): string {
  return `${snapshot.serverId}|${snapshot.revision}|${snapshot.rooms
    .map((r) => `${r.id}@${r.updatedAt}:${r.agents.map((a) => a.id).join('+')}`)
    .join(',')}`;
}

/** Owns connection lifecycle and coalesces invalidations into authoritative state snapshots. */
export function useOfficeConnection(
  revision: number,
  onReconnect?: () => void,
) {
  const [snapshot, setSnapshot] = useState<OfficeSnapshot | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthFailed, setHealthFailed] = useState(false);
  const [connection, setConnection] = useState('连接中');
  const [tasksError, setError] = useState('');
  const refreshRef = useRef<() => void>(() => {});
  const probeRef = useRef<() => Promise<boolean>>(async () => false);
  const onReconnectRef = useRef(onReconnect);
  useEffect(() => {
    onReconnectRef.current = onReconnect;
  });

  useEffect(() => {
    let disposed = false;
    let busy = false;
    let pending = false;
    let socket: WebSocket | undefined;
    let socketOpen = false;
    let everOpened = false;
    let reconnectAttempt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setTimeout> | undefined;
    let invalidation: ReturnType<typeof setTimeout> | undefined;
    let current: OfficeSnapshot | null = null;
    let currentKey = '';
    const abort = new AbortController();

    const refresh = async () => {
      if (disposed) return;
      if (busy) {
        pending = true;
        return;
      }
      busy = true;
      try {
        const loaded = await loadOfficeState(
          api,
          abort.signal,
          (rooms) => {
            if (!disposed) useOfficeStore.getState().setRooms(rooms);
          },
          // Once a snapshot has been applied, the room list is only a fallback for a failed snapshot.
          { skipEagerRooms: current !== null },
        );
        if (disposed) return;
        setError(loaded.warning);
        const next = loaded.snapshot;
        if (!next) return;
        if (
          !current ||
          current.serverId !== next.serverId ||
          next.revision >= current.revision
        ) {
          const key = snapshotKey(next);
          if (key !== currentKey) {
            current = next;
            currentKey = key;
            useOfficeStore.getState().applySnapshot(next);
            setSnapshot(next);
          }
          setError('');
        }
      } catch (e) {
        if (!disposed) setError(e instanceof Error ? e.message : String(e));
      } finally {
        busy = false;
        if (pending && !disposed) {
          pending = false;
          void refresh();
        }
      }
    };

    let probeRequest = 0;
    const refreshHealth = async (force = false): Promise<boolean> => {
      const requestId = ++probeRequest;
      try {
        const h = await api.getHealth(force);
        if (disposed || requestId !== probeRequest) return false;
        if (!h.ok || !h.providers) throw new Error('Invalid health response');
        if (h.sessionToken) setClientSessionToken(h.sessionToken);
        setHealth(h);
        setHealthFailed(false);
        useOfficeStore.getState().setProviderCatalog(h.providers);
        return true;
      } catch {
        if (!disposed && requestId === probeRequest) setHealthFailed(true);
        return false;
      }
    };
    probeRef.current = () => refreshHealth(true);

    const schedulePoll = () => {
      clearTimeout(poll);
      if (disposed || document.hidden) return;
      poll = setTimeout(
        () => {
          void refresh();
          schedulePoll();
        },
        socketOpen ? POLL_CONNECTED_MS : POLL_DISCONNECTED_MS,
      );
    };
    const onVisibility = () => {
      if (document.hidden) {
        clearTimeout(poll);
        return;
      }
      void refresh();
      schedulePoll();
    };
    refreshRef.current = () => {
      void refresh();
    };

    const scheduleReconnect = () => {
      clearTimeout(retry);
      const ceiling = Math.min(
        RECONNECT_MAX_MS,
        RECONNECT_BASE_MS * 2 ** reconnectAttempt,
      );
      reconnectAttempt += 1;
      // Jitter keeps many tabs from reconnecting in lockstep after a server restart.
      retry = setTimeout(
        () => {
          void connect();
        },
        ceiling / 2 + Math.random() * (ceiling / 2),
      );
    };
    const connect = async () => {
      if (disposed) return;
      const token = await ensureSessionToken();
      if (disposed) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const qs = token ? `?token=${encodeURIComponent(token)}` : '';
      let ws: WebSocket;
      try {
        ws = new WebSocket(`${proto}://${location.host}/ws/office${qs}`);
      } catch {
        setConnection('实时连接不可用');
        return;
      }
      socket = ws;
      ws.onopen = () => {
        if (disposed) return;
        const reconnected = everOpened;
        everOpened = true;
        socketOpen = true;
        reconnectAttempt = 0;
        setConnection('实时连接');
        void refresh();
        void refreshHealth();
        schedulePoll();
        if (reconnected) onReconnectRef.current?.();
      };
      ws.onmessage = ({ data }) => {
        if (disposed) return;
        try {
          const event = JSON.parse(data);
          if (event.type === 'snapshot-invalidated') {
            // A handoff writes several adjacent task records. Fetch the final
            // snapshot once per burst without delaying live progress frames.
            if (!invalidation) {
              invalidation = setTimeout(() => {
                invalidation = undefined;
                void refresh();
              }, 80);
            }
            return;
          }
          if (event.roomId && event.agentId && event.status) {
            const task = current?.tasks.find((t) => t.id === event.taskId);
            if (
              !task ||
              ![
                'completed',
                'failed',
                'cancelled',
                'stalled',
                'interrupted',
              ].includes(task.status)
            ) {
              useOfficeStore.getState().pushEvent(event as OfficeEvent);
            }
          }
        } catch {
          /* Ignore malformed frames. */
        }
      };
      // Reconnection is driven solely by onclose; closing here guarantees it runs even if a
      // failed handshake leaves the socket half-open.
      ws.onerror = () => ws.close();
      ws.onclose = () => {
        if (disposed) return;
        socketOpen = false;
        setConnection('重连中');
        schedulePoll();
        scheduleReconnect();
      };
    };

    void refreshHealth();
    void refresh();
    void connect().catch(() => {
      if (!disposed) setConnection('实时连接不可用');
    });
    schedulePoll();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      abort.abort();
      clearTimeout(poll);
      clearTimeout(retry);
      clearTimeout(invalidation);
      document.removeEventListener('visibilitychange', onVisibility);
      socket?.close();
      refreshRef.current = () => {};
      probeRef.current = async () => false;
    };
  }, []);

  useEffect(() => {
    if (revision > 0) refreshRef.current();
  }, [revision]);

  return {
    snapshot,
    health,
    healthFailed,
    refreshHealth: () => probeRef.current(),
    connection,
    tasksError,
    tasksLoading: !snapshot && !tasksError,
  };
}
