import { useState } from "react";
import type { AgentMemorySnapshot } from "@agent-office/shared";
import { api } from "../../api/client";

/**
 * 成员长期记忆（memory.md / shared.md / playbook.md）的快照与编辑草稿。
 * memoryLoadedFor 记录快照属于哪位成员，切换成员后调用方据此决定是否需要重新读取。
 */
export function useAgentMemory(roomId: string, onError: (message: string) => void) {
  const [snapshot, setSnapshot] = useState<AgentMemorySnapshot | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryLoadedFor, setMemoryLoadedFor] = useState<string | null>(null);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [playbookDraft, setPlaybookDraft] = useState("");
  const [sharedDraft, setSharedDraft] = useState("");

  const applySnapshot = (data: AgentMemorySnapshot) => {
    setSnapshot(data);
    setMemoryDraft(data.memory);
    setPlaybookDraft(data.playbook);
    setSharedDraft(data.sharedMemory);
  };

  const loadMemory = async (targetAgentId: string) => {
    setMemoryLoading(true);
    try {
      const data = await api.getAgentMemory(roomId, targetAgentId);
      applySnapshot(data);
      setMemoryLoadedFor(targetAgentId);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setMemoryLoading(false);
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
