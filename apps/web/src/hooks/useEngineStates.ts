import { useEffect, useRef, useState } from 'react';
import type { EngineStates } from '@agent-office/shared';
import { api } from '../api/client';

const POLL_MS = 6_000;
const MIN_GAP_MS = 1_500;

/**
 * Availability, load and cooldown per engine. Polled while a workspace is open and refreshed
 * when tasks change, so member selection and the status bar agree with the scheduler. Returns
 * undefined until the first answer, and stays undefined against a server without the endpoint.
 */
export function useEngineStates(
  roomId: string | null | undefined,
  enabled: boolean,
  revision: number,
): EngineStates | undefined {
  const [result, setResult] = useState<{ key: string; states: EngineStates }>();
  const last = useRef(0);
  const serialized = useRef('');

  useEffect(() => {
    if (!roomId || !enabled) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const load = async () => {
      last.current = Date.now();
      try {
        const states = await api.getEngines(roomId, controller.signal);
        const text = roomId + JSON.stringify(states);
        // An unchanged answer must not re-render the shell every few seconds.
        if (!controller.signal.aborted && text !== serialized.current) {
          serialized.current = text;
          setResult({ key: roomId, states });
        }
      } catch {
        /* Keep the last known state; the next poll retries. */
      }
      if (!controller.signal.aborted) timer = window.setTimeout(load, POLL_MS);
    };
    const wait = Math.max(0, MIN_GAP_MS - (Date.now() - last.current));
    timer = window.setTimeout(load, wait);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [roomId, enabled, revision]);

  return enabled && result && result.key === roomId ? result.states : undefined;
}
