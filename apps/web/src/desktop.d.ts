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
  openExternal?: (url: string) => Promise<boolean>;
}

declare global {
  interface Window {
    agentOfficeDesktop?: AgentOfficeDesktopBridge;
  }
}
