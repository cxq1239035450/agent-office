import type { TerminalClientMessage } from '@agent-office/shared';

/** Private IPC. Never forward a client frame directly to the native host. */
export type HostCommand =
  | { type: 'start'; file: string; args: string[]; cols: number; rows: number }
  | { type: 'bind'; generation: number }
  | Exclude<TerminalClientMessage, { type: 'attach' }>;

export type HostEvent =
  | { type: 'started' }
  | {
      type: 'screen';
      generation: number;
      cols: number;
      rows: number;
      screen: string;
    }
  | { type: 'data'; generation: number; data: string }
  | { type: 'exit'; exitCode: number }
  | { type: 'failed' };
