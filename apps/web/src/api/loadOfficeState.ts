import type { OfficeSnapshot, RoomConfig } from '@agent-office/shared';

interface OfficeSource {
  listRooms: (signal?: AbortSignal) => Promise<RoomConfig[]>;
  getSnapshot: (signal?: AbortSignal) => Promise<OfficeSnapshot>;
}

export interface LoadOfficeStateOptions {
  /** When true (after initial hydration), skip eager `/api/rooms` unless `/api/snapshot` fails. */
  skipEagerRooms?: boolean;
}

function isValidSnapshot(snapshot: unknown): snapshot is OfficeSnapshot {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const s = snapshot as Partial<OfficeSnapshot>;
  return (
    Array.isArray(s.rooms) &&
    Array.isArray(s.tasks) &&
    Array.isArray(s.approvals) &&
    Boolean(s.agentStates) &&
    typeof s.serverId === 'string' &&
    typeof s.revision === 'number'
  );
}

/** Room discovery must not depend on the newer task snapshot endpoint being available. */
export async function loadOfficeState(
  source: OfficeSource,
  signal: AbortSignal,
  onRooms: (rooms: RoomConfig[]) => void,
  options?: LoadOfficeStateOptions,
): Promise<{ snapshot: OfficeSnapshot | null; warning: string }> {
  if (options?.skipEagerRooms) {
    try {
      const snapshot = await source.getSnapshot(signal);
      if (!isValidSnapshot(snapshot)) {
        throw new Error('Invalid snapshot response');
      }
      return { snapshot, warning: '' };
    } catch {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      try {
        const rooms = await source.listRooms(signal);
        if (!Array.isArray(rooms))
          throw new Error('Invalid workspace response');
        if (!signal.aborted) onRooms(rooms);
        return {
          snapshot: null,
          warning:
            '工作室已加载，但实时快照暂不可用。若刚更新程序，请重启后端服务。',
        };
      } catch {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        throw new Error(
          '无法连接工作室服务，原有数据未被删除。请检查后端服务后重试。',
        );
      }
    }
  }

  let authoritative = false;
  const roomsRequest = source.listRooms(signal).then((rooms) => {
    if (!Array.isArray(rooms)) throw new Error('Invalid workspace response');
    if (!signal.aborted && !authoritative) onRooms(rooms);
    return rooms;
  });
  // Install the rejection handler immediately; the two requests are independent.
  const roomsResult = roomsRequest.then(
    (rooms) => ({ rooms }),
    (error) => ({ error }),
  );
  try {
    const snapshot = await source.getSnapshot(signal);
    if (!isValidSnapshot(snapshot)) {
      throw new Error('Invalid snapshot response');
    }
    authoritative = true;
    return { snapshot, warning: '' };
  } catch {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const fallback = await roomsResult;
    if ('error' in fallback) {
      throw new Error(
        '无法连接工作室服务，原有数据未被删除。请检查后端服务后重试。',
      );
    }
    return {
      snapshot: null,
      warning:
        '工作室已加载，但实时快照暂不可用。若刚更新程序，请重启后端服务。',
    };
  }
}
