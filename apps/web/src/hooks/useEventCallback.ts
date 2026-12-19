import { useCallback, useLayoutEffect, useRef } from 'react';

/**
 * Returns a callback with a permanent identity that always invokes the latest `fn`, so handlers
 * passed to memoized scene components do not invalidate them on every parent render.
 * Only call the result from event handlers or effects, never during render.
 */
export function useEventCallback<Args extends unknown[], R>(
  fn: (...args: Args) => R,
): (...args: Args) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: Args) => ref.current(...args), []);
}
