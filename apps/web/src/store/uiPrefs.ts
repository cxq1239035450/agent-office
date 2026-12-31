import { create } from 'zustand';
import {
  isCollaborationOptions,
  normalizeCollaborationPrefs,
  type RoomModes,
  type CollaborationOptions,
  type RoomConfig,
} from '@agent-office/shared';

const defaultMode: CollaborationOptions = { mode: 'auto' };
export function useCollaborationOptions(room: RoomConfig | null) {
  return useUiPrefs((s) => {
    const pref = room && s.collaboration[room.id];
    return pref?.settings?.[pref.mode] ?? defaultMode;
  });
}

export type SidebarSort = 'floor' | 'recent' | 'name' | 'custom';
export type ThemePreference = 'light' | 'dark' | 'system';

export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 480;

interface UiPrefsState {
  /** Folders the user expanded or folded by hand; others follow the selection. */
  folders: Record<string, boolean>;
  pinned: string[];
  sort: SidebarSort;
  /** Room ids in the user's drag order, used when `sort` is `custom`. */
  order: string[];
  /** Per-member and per-goal read markers. Values are result completion timestamps. */
  seen: Record<string, string>;
  /** Results completed before the first launch never count as unread. */
  seenSince: string;
  /** `null` keeps the responsive default width from studioHome.css. */
  sidebarWidth: number | null;
  theme: ThemePreference;
  /** Room-specific preference for this device. */
  collaboration: Record<string, RoomModes>;
  setCollaboration: (roomId: string, options: CollaborationOptions) => void;
  setFolder: (roomId: string, open: boolean) => void;
  togglePin: (roomId: string) => void;
  setSort: (sort: SidebarSort) => void;
  setOrder: (order: string[]) => void;
  markSeen: (key: string, at?: string) => void;
  setSidebarWidth: (width: number | null) => void;
  setTheme: (theme: ThemePreference) => void;
}

type PersistedPrefs = Pick<
  UiPrefsState,
  | 'folders'
  | 'pinned'
  | 'sort'
  | 'order'
  | 'seen'
  | 'seenSince'
  | 'sidebarWidth'
  | 'theme'
  | 'collaboration'
>;

const STORAGE_KEY = 'agent_office_ui_prefs';
const LEGACY_FOLDER_KEY = 'agent_office_sidebar_folders';
const SORTS: SidebarSort[] = ['floor', 'recent', 'name', 'custom'];
const THEMES: ThemePreference[] = ['light', 'dark', 'system'];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const stringArray = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

function pickRecord<T>(
  v: unknown,
  guard: (x: unknown) => x is T,
): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  if (isRecord(v)) {
    for (const [key, x] of Object.entries(v)) if (guard(x)) out[key] = x;
  }
  return out;
}

export const clampSidebarWidth = (width: number) =>
  Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));

/** localStorage may throw in private mode or be hand-edited; every field falls back on its own. */
function readPrefs(): PersistedPrefs {
  let raw: unknown;
  let legacyFolders: unknown = null;
  try {
    const text = localStorage.getItem(STORAGE_KEY);
    raw = text ? JSON.parse(text) : null;
    if (!raw) {
      const legacy = localStorage.getItem(LEGACY_FOLDER_KEY);
      legacyFolders = legacy ? JSON.parse(legacy) : null;
    }
  } catch {
    raw = null;
  }
  const v = isRecord(raw) ? raw : {};
  const width = typeof v.sidebarWidth === 'number' ? v.sidebarWidth : null;
  return {
    collaboration: normalizeCollaborationPrefs(v.collaboration),
    folders: pickRecord(
      v.folders ?? legacyFolders,
      (x): x is boolean => typeof x === 'boolean',
    ),
    pinned: stringArray(v.pinned),
    sort: SORTS.includes(v.sort as SidebarSort)
      ? (v.sort as SidebarSort)
      : 'floor',
    order: stringArray(v.order),
    seen: pickRecord(v.seen, (x): x is string => typeof x === 'string'),
    seenSince:
      typeof v.seenSince === 'string' ? v.seenSince : new Date().toISOString(),
    sidebarWidth:
      width !== null && Number.isFinite(width)
        ? clampSidebarWidth(width)
        : null,
    theme: THEMES.includes(v.theme as ThemePreference)
      ? (v.theme as ThemePreference)
      : 'light',
  };
}

function writePrefs(state: PersistedPrefs) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* Losing persistence only resets the sidebar layout on the next launch. */
  }
}

export const useUiPrefs = create<UiPrefsState>((set) => ({
  ...readPrefs(),
  setFolder: (roomId, open) =>
    set((s) => ({ folders: { ...s.folders, [roomId]: open } })),
  togglePin: (roomId) =>
    set((s) => ({
      pinned: s.pinned.includes(roomId)
        ? s.pinned.filter((id) => id !== roomId)
        : [...s.pinned, roomId],
    })),
  setSort: (sort) => set({ sort }),
  setOrder: (order) => set({ order, sort: 'custom' }),
  markSeen: (key, at = new Date().toISOString()) =>
    set((s) =>
      s.seen[key] && s.seen[key] >= at ? s : { seen: { ...s.seen, [key]: at } },
    ),
  setSidebarWidth: (width) =>
    set({ sidebarWidth: width === null ? null : clampSidebarWidth(width) }),
  setTheme: (theme) => set({ theme }),
  setCollaboration: (roomId, options) => {
    if (!isCollaborationOptions(options) || options.resumeFrom) return;
    set((s) => ({
      collaboration: {
        ...s.collaboration,
        [roomId]: {
          mode: options.mode,
          settings: {
            ...s.collaboration[roomId]?.settings,
            [options.mode]: options,
          },
        },
      },
    }));
    const bridge = typeof window !== 'undefined' && window.agentOfficeDesktop;
    if (bridge)
      void bridge
        .saveCollaborationPrefs?.(useUiPrefs.getState().collaboration)
        .catch(() => {});
  },
}));

/** Ignore a late read if a user already chose another mode while starting up. */
export async function restoreDesktopModes() {
  const bridge = window.agentOfficeDesktop;
  if (!bridge?.getCollaborationPrefs) return;
  const before = useUiPrefs.getState().collaboration;
  const saved = await bridge.getCollaborationPrefs().catch(() => null);
  if (saved && before === useUiPrefs.getState().collaboration) {
    useUiPrefs.setState({ collaboration: normalizeCollaborationPrefs(saved) });
  }
}

useUiPrefs.subscribe((s) =>
  writePrefs({
    folders: s.folders,
    pinned: s.pinned,
    sort: s.sort,
    order: s.order,
    seen: s.seen,
    seenSince: s.seenSince,
    sidebarWidth: s.sidebarWidth,
    theme: s.theme,
    collaboration: s.collaboration,
  }),
);

const DARK_QUERY = '(prefers-color-scheme: dark)';

function applyTheme(theme: ThemePreference) {
  const dark =
    theme === 'dark' ||
    (theme === 'system' && window.matchMedia(DARK_QUERY).matches);
  const root = document.documentElement;
  root.dataset.theme = dark ? 'dark' : 'light';
  root.style.colorScheme = dark ? 'dark' : 'light';
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', dark ? '#18191c' : '#f5f5f6');
}

/** Runs once at startup so the first frame already uses the stored theme. */
export function installThemeSync() {
  applyTheme(useUiPrefs.getState().theme);
  useUiPrefs.subscribe((s, prev) => {
    if (s.theme !== prev.theme) applyTheme(s.theme);
  });
  window.matchMedia(DARK_QUERY).addEventListener('change', () => {
    if (useUiPrefs.getState().theme === 'system') applyTheme('system');
  });
}
