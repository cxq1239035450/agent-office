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
