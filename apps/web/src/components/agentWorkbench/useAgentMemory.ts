import { useEffect, useRef, useState } from 'react';
import type { AgentMemorySnapshot } from '@agent-office/shared';
import { api, isAbortError } from '../../api/client';

/**
 * 成员长期记忆（memory.md / shared.md / playbook.md）的快照与编辑草稿。
 * memoryLoadedFor 记录快照属于哪位成员，切换成员后调用方据此决定是否需要重新读取。
 */
export function useAgentMemory(
  roomId: string,
  onError: (message: string) => void,
) {
  const [snapshot, setSnapshot] = useState<AgentMemorySnapshot | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryLoadedFor, setMemoryLoadedFor] = useState<string | null>(null);
  const [memoryDraft, setMemoryDraft] = useState('');
  const [playbookDraft, setPlaybookDraft] = useState('');
  const [sharedDraft, setSharedDraft] = useState('');
  const memoryRequest = useRef<AbortController | null>(null);

  useEffect(() => () => memoryRequest.current?.abort(), []);

  const applySnapshot = (data: AgentMemorySnapshot) => {
    setSnapshot(data);
    setMemoryDraft(data.memory);
    setPlaybookDraft(data.playbook);
    setSharedDraft(data.sharedMemory);
  };

  // A slower response for a previously selected member must not overwrite the current one.
  const loadMemory = async (targetAgentId: string) => {
    memoryRequest.current?.abort();
    const controller = new AbortController();
    memoryRequest.current = controller;
    setMemoryLoading(true);
    try {
      const data = await api.getAgentMemory(
        roomId,
        targetAgentId,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      applySnapshot(data);
      setMemoryLoadedFor(targetAgentId);
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) return;
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      if (memoryRequest.current === controller) {
        memoryRequest.current = null;
        setMemoryLoading(false);
      }
    }
  };

  return {
    snapshot,
    memoryLoading,
    memoryLoadedFor,
    memoryDraft,
    setMemoryDraft,
    playbookDraft,
    setPlaybookDraft,
    sharedDraft,
    setSharedDraft,
    applySnapshot,
    loadMemory,
  };
}
