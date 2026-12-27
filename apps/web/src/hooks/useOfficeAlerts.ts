import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ALERT_LABELS,
  normalizeAlertPreferences,
  type AlertPreferences,
  type OfficeAlert,
  type OfficeSnapshot,
} from '@agent-office/shared';
import {
  officeAlerts,
  newAlerts,
  rememberAlerts,
  shouldNotify,
} from '../components/officeAlerts';
import { useEventCallback } from './useEventCallback';

const storageKey = 'agent-office:notifications:v1';

function loadBrowserPrefs() {
  try {
    return normalizeAlertPreferences(
      JSON.parse(localStorage.getItem(storageKey) ?? 'null'),
    );
  } catch {
    return normalizeAlertPreferences(null);
  }
}

/** Only new state transitions trigger a toast. The badges remain live while notifications are muted. */
export function useOfficeAlerts(
  snapshot: OfficeSnapshot | null,
  disabled: boolean,
  onOpen: (alert: OfficeAlert) => void,
) {
  const desktop = window.agentOfficeDesktop;
  const [prefs, setPrefs] = useState(loadBrowserPrefs);
  const [ready, setReady] = useState(!desktop?.getAlertPreferences);
  const previous = useRef<{ serverId: string; keys: Set<string> } | null>(null);
  const entries = useMemo(
    () => (snapshot ? officeAlerts(snapshot) : []),
    [snapshot],
  );
  const items = useMemo(() => {
    const seen = new Set(prefs.acknowledged);
    return disabled
      ? []
      : entries.filter((e) => e.alert.kind !== 'completed' && !seen.has(e.key));
  }, [disabled, entries, prefs.acknowledged]);
  useEffect(() => {
    if (!desktop?.getAlertPreferences) return;
    let mounted = true;
    void desktop
      .getAlertPreferences()
      .then((value) => {
        if (mounted && value) setPrefs(normalizeAlertPreferences(value));
      })
      .catch(() => {})
      .finally(() => {
        if (mounted) setReady(true);
      });
    return () => {
      mounted = false;
    };
  }, [desktop]);

  const save = useEventCallback((patch: Partial<AlertPreferences>) => {
    const next = normalizeAlertPreferences({ ...prefs, ...patch });
    setPrefs(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* session-only */
    }
    void desktop?.saveAlertPreferences?.(next).catch(() => {});
  });
  const open = useEventCallback((alert: OfficeAlert) => {
    if (!disabled) onOpen(alert);
  });
  useEffect(() => desktop?.onAlertClick?.(open), [desktop, open]);
  useEffect(() => {
    const original = document.title;
    if (items.length) document.title = '(' + items.length + ') ' + original;
    void desktop?.setAttentionCount?.(items.length).catch(() => {});
    return () => {
      document.title = original;
    };
  }, [items.length, desktop]);

  useEffect(() => {
    if (!snapshot || !ready) return;
    const last = previous.current;
    const seen = last?.serverId === snapshot.serverId ? last.keys : undefined;
    previous.current = {
      serverId: snapshot.serverId,
      keys: rememberAlerts(seen, entries),
    };
    if (disabled) return;
    const transitions = newAlerts(seen, entries);
    for (const { alert, key } of transitions) {
      if (
        !shouldNotify(prefs, alert.kind, new Date()) ||
        prefs.acknowledged.includes(key)
      )
        continue;
      if (desktop?.notify) {
        void desktop.notify(alert).catch(() => {});
      } else if (
        (document.hidden || !document.hasFocus()) &&
        'Notification' in window &&
        Notification.permission === 'granted'
      ) {
        try {
          const notice = new Notification('Agent Office', {
            body: ALERT_LABELS[alert.kind],
            tag: key,
          });
          notice.onclick = () => {
            window.focus();
            open(alert);
            notice.close();
          };
        } catch {
          /* The inbox and title still work without native notification support. */
        }
      }
    }
  }, [disabled, desktop, entries, open, prefs, ready, snapshot]);
  return { items, prefs, save, ready };
}
