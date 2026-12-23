import { useEffect, useRef, useState } from 'react';
import type { TaskDetailResponse, TaskRecord } from '@agent-office/shared';
import { api } from '../api/client';

/** The caller keys the reply by task and completion. Ignore late responses on navigation. */
export function useTaskReply(task: TaskRecord) {
  const [detail, setDetail] = useState<TaskDetailResponse>();
  const [error, setError] = useState('');
  const pending = useRef<Promise<TaskDetailResponse> | null>(null);
  useEffect(() => {
    // The source task owns a review's verdict. Never display raw reviewer output here.
    if (task.reviewOf) return;
    let cancelled = false;
    pending.current ??= api.getTaskDetail(task.roomId, task.id);
    pending.current.then(
      (value) => {
        if (!cancelled) setDetail(value);
      },
      (err) => {
        if (!cancelled)
          setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [task.roomId, task.id, task.reviewOf]);
  return { detail, error };
}
