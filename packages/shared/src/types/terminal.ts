import type { CliProvider } from './workspace.js';

export type TerminalKind = 'agent' | 'shell';

/** A WebSocket binds once to one member. Later input never names another target. */
export interface TerminalAttach {
  type: 'attach';
  token: string;
  roomId: string;
  agentId: string;
  mode: 'open' | 'resume';
  kind: TerminalKind;
  cols: number;
  rows: number;
  sessionId?: string;
}

export type TerminalClientMessage =
  | TerminalAttach
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'stop' };

export type TerminalErrorCode =
  'auth' | 'missing' | 'invalid' | 'launch' | 'replaced' | 'busy';

export type TerminalServerMessage =
  | {
      type: 'ready';
      sessionId: string;
      kind: TerminalKind;
      provider?: CliProvider;
      model?: string;
      cols: number;
      rows: number;
      reused: boolean;
      screen: string;
    }
  | { type: 'data'; data: string }
  | { type: 'exit'; exitCode: number }
  | { type: 'error'; code: TerminalErrorCode; message: string };

/** Read-only summary of a running background member PTY session (`GET /api/terminals`). */
export interface TerminalSessionSummary {
  /** Unique live PTY session UUID. */
  sessionId: string;
  /** Owning workspace identifier. */
  roomId: string;
  /** Owning member identifier within the workspace. */
  agentId: string;
  /** Whether the PTY runs the member's coding agent CLI or a system shell. */
  kind: TerminalKind;
  /** Whether an active browser/desktop/mobile terminal pane is currently attached. */
  attached: boolean;
}
