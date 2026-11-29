import type { OfficeSnapshot, RoomConfig } from '@agent-office/shared';

interface OfficeSource {
  listRooms: (signal?: AbortSignal) => Promise<RoomConfig[]>;
  getSnapshot: (signal?: AbortSignal) => Promise<OfficeSnapshot>;
}

/** Room discovery must not depend on the newer task snapshot endpoint being available. */
export async function loadOfficeState(
  source: OfficeSource,
  signal: AbortSignal,
  onRooms: (rooms: RoomConfig[]) => void,
): Promise<{ snapshot: OfficeSnapshot | null; warning: string }> {
  let authoritative = false;
  const roomsRequest = source.listRooms(signal).then(rooms => {
    if (!Array.isArray(rooms)) throw new Error('Invalid workspace response');
    if (!signal.aborted && !authoritative) onRooms(rooms);
    return rooms;
  });
  // Install the rejection handler immediately; the two requests are independent.
  const roomsResult = roomsRequest.then(rooms => ({ rooms }), error => ({ error }));
  try {
    const snapshot = await source.getSnapshot(signal);
    if (!snapshot || !Array.isArray(snapshot.rooms) || !Array.isArray(snapshot.tasks)
      || !Array.isArray(snapshot.approvals) || !snapshot.agentStates || typeof snapshot.serverId !== 'string'
      || typeof snapshot.revision !== 'number') throw new Error('Invalid snapshot response');
    authoritative = true;
    return { snapshot, warning: '' };
  } catch {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const fallback = await roomsResult;
    if ('error' in fallback) throw new Error('无法连接工作室服务，原有数据未被删除。请检查后端服务后重试。');
    return { snapshot: null, warning: '工作室已加载，但实时快照暂不可用。若刚更新程序，请重启后端服务。' };
  }
}
