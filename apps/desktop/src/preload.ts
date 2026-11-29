import { contextBridge, ipcRenderer } from 'electron';

/**
 * Minimal, sandbox-compatible Electron preload bridge (`sandbox: true`, `contextIsolation: true`).
 * Exposes strictly typed OS shell & native folder-picker helpers via `window.agentOfficeDesktop`.
 */
export interface AgentOfficeDesktopBridge {
  isDesktop: true;
  platform: string;
  getMeta: () => Promise<{
    isDesktop: true;
    platform: string;
    version: string;
    userDataDir: string;
  }>;
  pickDirectory: () => Promise<string | null>;
  openPath: (targetPath: string) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
}

const bridge: AgentOfficeDesktopBridge = {
  isDesktop: true,
  platform: process.platform,
  getMeta: () => ipcRenderer.invoke('desktop:meta'),
  pickDirectory: () => ipcRenderer.invoke('desktop:pick-directory'),
  openPath: (targetPath: string) =>
    ipcRenderer.invoke('desktop:open-path', targetPath),
  openExternal: (url: string) =>
    ipcRenderer.invoke('desktop:open-external', url),
};

contextBridge.exposeInMainWorld('agentOfficeDesktop', bridge);
