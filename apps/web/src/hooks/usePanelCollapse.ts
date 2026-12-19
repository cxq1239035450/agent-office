import { useCallback, useEffect, useState } from 'react';

const LEFT_COLLAPSED_KEY = 'agent_office_left_collapsed';
const RIGHT_COLLAPSED_KEY = 'agent_office_right_collapsed';
const COMPACT_LAYOUT_QUERY = '(max-width: 1100px)';

/** localStorage 在隐私模式或受限沙箱中可能抛错，此时退回默认值而不是让壳层渲染失败。 */
function readPersistedBool(key: string, fallback = false): boolean {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === '1';
  } catch {
    return fallback;
  }
}

function writePersistedBool(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    /* 持久化失败只影响下次打开的默认折叠状态 */
  }
}

/**
 * 左侧工作区栏与右侧详情抽屉的折叠状态。
 * 状态跨刷新持久化；窄屏（<= 1100px）下右侧抽屉会被强制收起，避免遮挡 2.5D 画布。
 */
export function usePanelCollapse() {
  const [leftCollapsed, setLeftCollapsed] = useState(() =>
    readPersistedBool(LEFT_COLLAPSED_KEY, false),
  );
  const [rightCollapsed, setRightCollapsed] = useState(
    () =>
      window.matchMedia(COMPACT_LAYOUT_QUERY).matches ||
      readPersistedBool(RIGHT_COLLAPSED_KEY, false),
  );

  useEffect(() => {
    const compact = window.matchMedia(COMPACT_LAYOUT_QUERY);
    const collapse = () => {
      if (compact.matches) setRightCollapsed(true);
    };
    compact.addEventListener('change', collapse);
    return () => compact.removeEventListener('change', collapse);
  }, []);

  const toggleLeft = useCallback(
    () =>
      setLeftCollapsed((prev) => {
        const next = !prev;
        writePersistedBool(LEFT_COLLAPSED_KEY, next);
        return next;
      }),
    [],
  );

  /** 传入 forceOpen 时按指定方向切换（true 展开 / false 收起），否则取反。 */
  const toggleRight = useCallback(
    (forceOpen?: boolean) =>
      setRightCollapsed((prev) => {
        const next = forceOpen !== undefined ? !forceOpen : !prev;
        writePersistedBool(RIGHT_COLLAPSED_KEY, next);
        return next;
      }),
    [],
  );

  return { leftCollapsed, rightCollapsed, toggleLeft, toggleRight };
}
