import { useEffect, useRef, useState } from 'react';
import type { TaskDetailResponse, TaskRecord } from '@agent-office/shared';
import { api } from '../api/client';

/** The caller keys the reply by task and completion. Ignore late responses on navigation. */
export function useTaskReply(task: TaskRecord, enabled = true) {
  const key = JSON.stringify([task.roomId, task.id, task.completedAt]);
  const [reply, setReply] = useState<{
    key: string;
    detail?: TaskDetailResponse;
    error?: string;
  }>();
  const pending = useRef<{
    key: string;
    request: Promise<TaskDetailResponse>;
  } | null>(null);
  useEffect(() => {
    if (!enabled || task.reviewOf) return;
    let cancelled = false;
    if (pending.current?.key !== key) {
      pending.current = {
        key,
        request: api.getTaskDetail(task.roomId, task.id),
      };
    }
    pending.current.request.then(
      (detail) => {
        if (!cancelled) setReply({ key, detail });
      },
      (err) => {
        if (!cancelled) {
          pending.current = null;
          setReply({
            key,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, key, task.roomId, task.id, task.reviewOf]);
  return enabled && !task.reviewOf && reply?.key === key
    ? reply
    : { detail: undefined, error: '' };
}
