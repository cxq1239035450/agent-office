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

/** Owns connection lifecycle and coalesces invalidations into authoritative state snapshots. */
export function useOfficeConnection(revision: number) {
  const [snapshot, setSnapshot] = useState<OfficeSnapshot | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthFailed, setHealthFailed] = useState(false);
  const [connection, setConnection] = useState('连接中');
  const [tasksError, setError] = useState('');
  const refreshRef = useRef<() => void>(() => {});
  const probeRef = useRef<() => Promise<boolean>>(async () => false);

  useEffect(() => {
    let disposed = false;
    let busy = false;
    let pending = false;
    let wsOpen = false;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let current: OfficeSnapshot | null = null;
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
          { skipEagerRooms: current !== null },
        );
        if (disposed) return;
        setError(loaded.warning);
        const next = loaded.snapshot;
        if (!next) return;
        if (
          !disposed &&
          (!current ||
            current.serverId !== next.serverId ||
            next.revision >= current.revision)
        ) {
          current = next;
          useOfficeStore.getState().applySnapshot(next);
          setSnapshot(next);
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
        if (h.sessionToken) {
          setClientSessionToken(h.sessionToken);
        }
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

    refreshRef.current = () => {
      void refresh();
    };

    const connect = async () => {
      void refreshHealth();
      const token = await ensureSessionToken();
      if (disposed) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const qs = token ? `?token=${encodeURIComponent(token)}` : '';
      socket = new WebSocket(`${proto}://${location.host}/ws/office${qs}`);
      socket.onopen = () => {
        wsOpen = true;
        if (!disposed) {
          setConnection('实时连接');
          void refresh();
        }
      };
      socket.onmessage = ({ data }) => {
        if (disposed) return;
        try {
          const event = JSON.parse(data);
          if (event.type === 'snapshot-invalidated') {
            void refresh();
            return;
          }
          if (event.roomId && event.agentId && event.status) {
            const task = current?.tasks.find((t) => t.id === event.taskId);
            if (
              !task ||
              !['completed', 'failed', 'cancelled', 'stalled'].includes(
                task.status,
              )
            ) {
              useOfficeStore.getState().pushEvent(event as OfficeEvent);
            }
          }
        } catch {
          /* Ignore malformed frames. */
        }
      };
      socket.onclose = () => {
        wsOpen = false;
        if (!disposed) {
          setConnection('重连中');
          retry = setTimeout(() => {
            void connect();
          }, 3000);
        }
      };
    };

    void refresh();
    void connect().catch(() => {
      if (!disposed) setConnection('实时连接不可用');
    });

    // When WS is open, snapshot-invalidated pushes updates immediately; only run a light 25s safety sync.
    // When WS is disconnected, poll every 5s so task states stay fresh.
    let tickCount = 0;
    const poll = setInterval(() => {
      tickCount += 1;
      if (!wsOpen || tickCount % 5 === 0) {
        void refresh();
      }
    }, 5000);

    return () => {
      disposed = true;
      abort.abort();
      clearInterval(poll);
      clearTimeout(retry);
      socket?.close();
      refreshRef.current = () => {};
      probeRef.current = async () => false;
    };
  }, []);

  useEffect(() => {
    refreshRef.current();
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
