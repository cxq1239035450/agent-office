/** Navigation always uses validated task/room IDs, never paths or executable links. */
export interface OfficeAlert {
  kind: 'approval' | 'failed' | 'review' | 'completed' | 'interrupted';
  roomId: string;
  taskId?: string;
  approvalId?: string;
}

/** Event toggles, optional local quiet hours, and a bounded history of acknowledged alerts. */
export interface AlertPreferences {
  enabled: boolean;
  muted: OfficeAlert['kind'][];
  quiet: boolean;
  from: string;
  until: string;
  acknowledged: string[];
}

export const ALERT_LABELS: Record<OfficeAlert['kind'], string> = {
  approval: '有审批待确认',
  interrupted: '任务已中断',
  failed: '任务执行受阻',
  review: '复查需要处理',
  completed: '任务已完成',
};

/** Only IDs are accepted across IPC. Never let a renderer supply arbitrary native notification text. */
export function isOfficeAlert(value: unknown): value is OfficeAlert {
  if (!value || typeof value !== 'object') return false;
  const alert = value as Record<string, unknown>;
  const id = (part: unknown) =>
    typeof part === 'string' && /^[\w-]{1,160}$/.test(part);
  return (
    typeof alert.kind === 'string' &&
    Object.hasOwn(ALERT_LABELS, alert.kind) &&
    id(alert.roomId) &&
    (alert.kind === 'approval'
      ? id(alert.approvalId) && (alert.taskId === undefined || id(alert.taskId))
      : id(alert.taskId) && alert.approvalId === undefined) &&
    Object.keys(alert).every((key) =>
      ['kind', 'roomId', 'taskId', 'approvalId'].includes(key),
    )
  );
}

/** Preferences may have been written by an older client. Unknown fields never reach the desktop profile. */
export function normalizeAlertPreferences(input: unknown): AlertPreferences {
  const value = (
    input && typeof input === 'object' ? input : {}
  ) as Partial<AlertPreferences>;
  const time = (input: unknown, fallback: string) =>
    typeof input === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input)
      ? input
      : fallback;
  return {
    enabled: value.enabled !== false,
    muted: (Object.keys(ALERT_LABELS) as OfficeAlert['kind'][]).filter(
      (kind) => Array.isArray(value.muted) && value.muted.includes(kind),
    ),
    quiet: value.quiet === true,
    from: time(value.from, '22:00'),
    until: time(value.until, '08:00'),
    acknowledged: Array.isArray(value.acknowledged)
      ? value.acknowledged
          .filter((v) => typeof v === 'string' && /^[\w:.-]{1,260}$/.test(v))
          .slice(-300)
      : [],
  };
}

/** Metadata returned by the Electron main process for `desktop:meta`. */
export interface AgentOfficeDesktopMeta {
  isDesktop: true;
  /** Node.js `process.platform` value of the desktop host (e.g. `win32`, `darwin`). */
  platform: string;
  /** Desktop application version from `apps/desktop/package.json`. */
  version: string;
  /** Absolute Electron `userData` directory (embedded SQLite lives in `<userDataDir>/data`). */
  userDataDir: string;
}

/**
 * Bridge exposed by the sandboxed Electron preload as `window.agentOfficeDesktop`.
 * Pure type contract shared by `apps/desktop/src/preload.ts` and the web renderer.
 */
export interface AgentOfficeDesktopBridge {
  isDesktop: true;
  platform: string;
  /** Show a background notification. Bodies are generated in the main process. */
  getAlertPreferences: () => Promise<AlertPreferences | null>;
  saveAlertPreferences: (value: AlertPreferences) => Promise<boolean>;
  notify: (alert: OfficeAlert) => Promise<boolean>;
  /** Count unresolved approvals and work needing human attention. */
  setAttentionCount: (count: number) => Promise<void>;
  /** Remove the IPC subscription when the workbench unmounts. */
  onAlertClick: (listener: (alert: OfficeAlert) => void) => () => void;
  getMeta: () => Promise<AgentOfficeDesktopMeta>;
  /** The embedded browser origin changes on restart. Only room-specific mode settings are shared. */
  getCollaborationPrefs: () => Promise<unknown>;
  saveCollaborationPrefs: (prefs: unknown) => Promise<boolean>;
  /** Available only to the main workbench frame of an embedded server. */
  getTerminalToken: () => Promise<string | null>;
  /** Opens the native folder picker; resolves `null` when cancelled. */
  pickDirectory: () => Promise<string | null>;
  /** Reveals an existing local directory in the OS file manager; files and non-directories are rejected (`false`). */
  openPath: (targetPath: string) => Promise<boolean>;
  /** Opens an `http:` / `https:` URL in the default browser; other protocols are rejected (`false`). */
  openExternal: (url: string) => Promise<boolean>;
}
