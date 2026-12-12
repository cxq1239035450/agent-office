import { useEffect, useRef, useState } from 'react';
import type { OfficeEvent, OfficeSnapshot, RoomConfig } from '@agent-office/shared';
import { loadOfficeState } from '../api/loadOfficeState';
import { api, type HealthResponse } from '../api/client';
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
export function useOfficeConnection(revision: number, onReconnect?: () => void) {
 const [snapshot, setSnapshot] = useState<OfficeSnapshot | null>(null);
 const [health, setHealth] = useState<HealthResponse | null>(null);
 const [healthFailed, setHealthFailed] = useState(false);
 const [connection, setConnection] = useState('连接中');
 const [tasksError, setError] = useState('');
 const refreshRef = useRef<() => void>(() => {});
 const onReconnectRef = useRef(onReconnect);
 useEffect(() => { onReconnectRef.current = onReconnect; });
 useEffect(() => {
  let disposed = false, busy = false, pending = false;
  let socket: WebSocket | undefined;
  let socketOpen = false, everOpened = false, reconnectAttempt = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let current: OfficeSnapshot | null = null;
  let currentKey = '';
  const abort = new AbortController();
  const refresh = async () => {
   if (disposed) return;
   if (busy) { pending = true; return; }
   busy = true;
   let lateRooms: RoomConfig[] | undefined;
   try {
    const loaded = await loadOfficeState(api, abort.signal, rooms => {
      if (disposed) return;
      // Once a snapshot has been applied, the room list is only a fallback for a failed snapshot.
      if (current) lateRooms = rooms;
      else useOfficeStore.getState().setRooms(rooms);
    });
    if (disposed) return;
    setError(loaded.warning);
    const next = loaded.snapshot;
    if (!next) {
     if (lateRooms) useOfficeStore.getState().setRooms(lateRooms);
     return;
    }
    if (!current || current.serverId !== next.serverId || next.revision >= current.revision) {
     const key = snapshotKey(next);
     if (key !== currentKey) {
      current = next; currentKey = key;
      useOfficeStore.getState().applySnapshot(next); setSnapshot(next);
     }
     setError('');
    }
   } catch(e) { if (!disposed) setError(e instanceof Error ? e.message : String(e)); }
   finally { busy = false; if (pending && !disposed) { pending = false; void refresh(); } }
  };
  const refreshHealth = () => {
   api.getHealth().then(h => { if (!disposed) {setHealth(h); setHealthFailed(false); useOfficeStore.getState().setProviderCatalog(h.providers);} }).catch(() => {if (!disposed) setHealthFailed(true);});
  };
  const schedulePoll = () => {
   clearTimeout(poll);
   if (disposed || document.hidden) return;
   poll = setTimeout(() => { void refresh(); schedulePoll(); }, socketOpen ? POLL_CONNECTED_MS : POLL_DISCONNECTED_MS);
  };
  const onVisibility = () => {
   if (document.hidden) { clearTimeout(poll); return; }
   void refresh();
   schedulePoll();
  };
  refreshRef.current = () => { void refresh(); };
  refreshHealth();
  const scheduleReconnect = () => {
   clearTimeout(retry);
   const ceiling = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** reconnectAttempt);
   reconnectAttempt += 1;
   // Jitter keeps many tabs from reconnecting in lockstep after a server restart.
   retry = setTimeout(connect, ceiling / 2 + Math.random() * (ceiling / 2));
  };
  const connect = () => {
   if (disposed) return;
   let ws: WebSocket;
   try {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/ws/office');
   } catch {
    setConnection('实时连接不可用');
    return;
   }
   socket = ws;
   ws.onopen = () => {
    if (disposed) return;
    const reconnected = everOpened;
    everOpened = true; socketOpen = true; reconnectAttempt = 0;
    setConnection('实时连接');
    void refresh(); refreshHealth(); schedulePoll();
    if (reconnected) onReconnectRef.current?.();
   };
   ws.onmessage = ({data}) => {
    if (disposed) return;
    try {
     const event = JSON.parse(data);
     if (event.type === 'snapshot-invalidated') { void refresh(); return; }
     if (event.roomId && event.agentId && event.status) {
      const task = current?.tasks.find(t => t.id === event.taskId);
      if (!task || !['completed','failed','cancelled','stalled'].includes(task.status)) useOfficeStore.getState().pushEvent(event as OfficeEvent);
     }
    } catch { /* Ignore malformed frames. */ }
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
  void refresh();
  connect();
  schedulePoll();
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
   disposed = true; abort.abort(); clearTimeout(poll); clearTimeout(retry);
   document.removeEventListener('visibilitychange', onVisibility);
   socket?.close(); refreshRef.current = () => {};
  };
 }, []);
 useEffect(() => { refreshRef.current(); }, [revision]);
 return {snapshot,health,healthFailed,connection,tasksError,tasksLoading: !snapshot && !tasksError};
}
