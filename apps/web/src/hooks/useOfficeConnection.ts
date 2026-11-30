import { useEffect, useRef, useState } from 'react';
import type { OfficeEvent, OfficeSnapshot } from '@agent-office/shared';
import { loadOfficeState } from '../api/loadOfficeState';
import { api, type HealthResponse } from '../api/client';
import { useOfficeStore } from '../store/officeStore';
/** Owns connection lifecycle and coalesces invalidations into authoritative state snapshots. */
export function useOfficeConnection(revision: number) {
 const [snapshot, setSnapshot] = useState<OfficeSnapshot | null>(null);
 const [health, setHealth] = useState<HealthResponse | null>(null);
 const [healthFailed, setHealthFailed] = useState(false);
 const [connection, setConnection] = useState('连接中');
 const [tasksError, setError] = useState('');
 const refreshRef = useRef<() => void>(() => {});
 useEffect(() => {
  let disposed = false, busy = false, pending = false;
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let current: OfficeSnapshot | null = null;
  const abort = new AbortController();
  const refresh = async () => {
   if (disposed) return;
   if (busy) { pending = true; return; }
   busy = true;
   try {
    const loaded = await loadOfficeState(api, abort.signal, rooms => {
      if (!disposed) useOfficeStore.getState().setRooms(rooms);
    });
    if (disposed) return;
    setError(loaded.warning);
    const next = loaded.snapshot;
    if (!next) return;
    if (!disposed && (!current || current.serverId !== next.serverId || next.revision >= current.revision)) {
     current = next; useOfficeStore.getState().applySnapshot(next); setSnapshot(next); setError('');
    }
   } catch(e) { if (!disposed) setError(e instanceof Error ? e.message : String(e)); }
   finally { busy = false; if (pending && !disposed) { pending = false; void refresh(); } }
  };
  const refreshHealth = () => {
   api.getHealth().then(h => { if (!disposed) {setHealth(h); setHealthFailed(false); useOfficeStore.getState().setProviderCatalog(h.providers);} }).catch(() => {if (!disposed) setHealthFailed(true);});
  };
  refreshRef.current = () => { void refresh(); };
  refreshHealth();
  const connect = () => {
   socket = new WebSocket((location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/ws/office');
   socket.onopen = () => { if (!disposed) {setConnection('实时连接'); void refresh(); refreshHealth();} };
   socket.onmessage = ({data}) => {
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
   socket.onclose = () => { if (!disposed) {setConnection('重连中');retry=setTimeout(connect,3000);} };
  };
  void refresh();
  try { connect(); } catch { setConnection('实时连接不可用'); }
  const poll = setInterval(() => { void refresh(); },5000);
  return () => { disposed=true; abort.abort();clearInterval(poll);clearTimeout(retry);socket?.close();refreshRef.current=()=>{}; };
 }, []);
 useEffect(() => { refreshRef.current(); }, [revision]);
 return {snapshot,health,healthFailed,connection,tasksError,tasksLoading: !snapshot && !tasksError};
}
