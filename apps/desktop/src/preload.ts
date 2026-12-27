import type { AgentOfficeDesktopBridge } from '@agent-office/shared';
import { contextBridge, ipcRenderer } from 'electron';

/**
 * Minimal, sandbox-compatible Electron preload bridge (`sandbox: true`, `contextIsolation: true`).
 * Exposes strictly typed OS shell & native folder-picker helpers via `window.agentOfficeDesktop`.
 * The shared import must stay type-only: sandboxed preloads cannot `require` workspace packages.
 */
const bridge: AgentOfficeDesktopBridge = {
  isDesktop: true,
  platform: process.platform,
  getMeta: () => ipcRenderer.invoke('desktop:meta'),
  getCollaborationPrefs: () => ipcRenderer.invoke('desktop:read-collaboration'),
  saveCollaborationPrefs: (prefs) =>
    ipcRenderer.invoke('desktop:save-collaboration', prefs),
  getTerminalToken: () => ipcRenderer.invoke('desktop:terminal-token'),
  pickDirectory: () => ipcRenderer.invoke('desktop:pick-directory'),
  openPath: (targetPath: string) =>
    ipcRenderer.invoke('desktop:open-path', targetPath),
  openExternal: (url: string) =>
    ipcRenderer.invoke('desktop:open-external', url),
};

contextBridge.exposeInMainWorld('agentOfficeDesktop', bridge);
