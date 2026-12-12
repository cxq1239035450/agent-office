import type { AgentOfficeDesktopBridge } from '@agent-office/shared';

declare global {
  interface Window {
    agentOfficeDesktop?: AgentOfficeDesktopBridge;
  }
}

export type { AgentOfficeDesktopBridge };
