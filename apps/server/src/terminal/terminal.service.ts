import {
  BadRequestException,
  Injectable,
  type OnModuleDestroy,
} from '@nestjs/common';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  RoomConfig,
  TerminalAttach,
  TerminalClientMessage,
  TerminalErrorCode,
  TerminalKind,
  TerminalServerMessage,
  TerminalSessionSummary,
} from '@agent-office/shared';
import type { HostEvent, HostCommand } from './host-protocol';
import { resolveTerminalLaunch } from './terminal-launch';

export interface TerminalPeer {
  send(frame: TerminalServerMessage): void;
  reject(code: TerminalErrorCode, message: string): void;
}

export interface TerminalBinding {
  receive(command: Exclude<TerminalClientMessage, TerminalAttach>): void;
  detach(): void;
}

interface Session {
  id: string;
  roomId: string;
  agentId: string;
  kind: TerminalKind;
  host: ChildProcess;
  generation: number;
  peer?: TerminalPeer;
  ready: boolean;
  reused: boolean;
  stopping: boolean;
  queued: number;
  ended: Promise<void>;
}

const HOST_FILE = join(
  __dirname,
  __filename.endsWith('.cjs') ? 'terminal-host.cjs' : 'terminal-host.js',
);

/** Owned by the local app server, independent of task dispatch and renderer lifetime. */
@Injectable()
export class TerminalService implements OnModuleDestroy {
  private readonly sessions = new Map<string, Session>();
  private closing = false;

  private notifyDesktop() {
    if (process.env.AGENT_OFFICE_ELECTRON_HOST === '1' && process.connected) {
      process.send?.(
        { type: 'agent-office:terminal-count', count: this.sessions.size },
        () => {},
      );
    }
  }

  private post(session: Session, command: HostCommand) {
    if (!session.host.connected) return;
    const cost = command.type === 'input' ? command.data.length + 32 : 32;
    session.queued += cost;
    session.host.send(command, (err) => {
      session.queued -= cost;
      if (err && !session.stopping) this.stop(session);
    });
  }

  private start(key: string, room: RoomConfig, request: TerminalAttach) {
    const { agentId, kind, cols, rows } = request;
    const agent = room.agents.find((a) => a.id === agentId);
    if (!agent) throw new BadRequestException('工作区内找不到该成员。');
    const launch = resolveTerminalLaunch(room, agent, kind);
    const profile =
      kind === 'agent' ? { provider: agent.provider, model: agent.model } : {};
    let host: ChildProcess;
    try {
      host = fork(HOST_FILE, [], {
        cwd: launch.cwd,
        env: {
          ...launch.env,
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        },
        execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      });
    } catch (error) {
      launch.cleanup?.();
      throw error;
    }
    let resolveEnd!: () => void;
    const session: Session = {
      id: randomUUID(),
      roomId: room.id,
      agentId,
      kind,
      host,
      generation: 0,
      ready: false,
      reused: false,
      stopping: false,
      queued: 0,
      ended: new Promise<void>((resolve) => {
        resolveEnd = resolve;
      }),
    };
    this.sessions.set(key, session);
    this.notifyDesktop();
    const timeout = setTimeout(() => this.stop(session), 15000);
    timeout.unref();
    const finish = (exitCode?: number) => {
      if (this.sessions.get(key) !== session) return;
      clearTimeout(timeout);
      this.sessions.delete(key);
      launch.cleanup?.();
      this.notifyDesktop();
      resolveEnd();
      if (exitCode === undefined) {
        session.peer?.reject(
          'launch',
          '终端进程未能启动或意外退出，请检查本机终端环境。',
        );
      } else {
        session.peer?.send({ type: 'exit', exitCode });
      }
      session.peer = undefined;
    };
    host.once('error', () => this.stop(session));
    host.once('close', () => finish());
    host.on('message', (event: HostEvent) => {
      if (event.type === 'started') return clearTimeout(timeout);
      if (event.type === 'failed') return finish();
      if (event.type === 'exit') return finish(event.exitCode);
      // Frames queued by an earlier renderer must not cross a takeover boundary.
      if (!session.peer || event.generation !== session.generation) return;
      if (event.type === 'screen') {
        session.ready = true;
        session.peer.send({
          type: 'ready',
          sessionId: session.id,
          kind,
          ...profile,
          reused: session.reused,
          cols: event.cols,
          rows: event.rows,
          screen: event.screen,
        });
      } else if (session.ready)
        session.peer.send({ type: 'data', data: event.data });
    });
    this.post(session, {
      type: 'start',
      file: launch.file,
      args: launch.args,
      cols,
      rows,
    });
    return session;
  }

  attach(
    room: RoomConfig,
    request: TerminalAttach,
    peer: TerminalPeer,
  ): TerminalBinding | undefined {
    const { agentId, roomId, sessionId, mode } = request;
    if (
      room.id !== roomId ||
      !room.agents.some((agent) => agent.id === agentId)
    ) {
      peer.reject('missing', '工作区或成员已不存在。');
      return;
    }
    const key = JSON.stringify([roomId, agentId]);
    const existing = this.sessions.get(key);
    if (this.closing || existing?.stopping) {
      peer.reject('busy', '终端正在关闭，请稍后再试。');
      return;
    }
    if (
      (mode === 'resume' && !existing) ||
      (sessionId && sessionId !== existing?.id)
    ) {
      peer.reject('missing', '原终端已结束，可重新开启。');
      return;
    }
    if (mode === 'resume' && sessionId && existing?.peer) {
      peer.reject('replaced', '终端已在其他窗口打开，请手动重新连接以接管。');
      return;
    }
    let session: Session;
    try {
      session = existing ?? this.start(key, room, request);
    } catch (error) {
      peer.reject(
        'launch',
        error instanceof BadRequestException
          ? error.message
          : '无法启动终端，请检查引擎和工作目录。',
      );
      return;
    }
    const previous = session.peer;
    session.peer = peer;
    session.generation++;
    session.ready = false;
    session.reused = Boolean(existing);
    previous?.reject('replaced', '终端已在其他窗口打开。');
    this.post(session, { type: 'bind', generation: session.generation });
    return {
      receive: (command) => {
        if (session.peer !== peer || session.stopping || !session.ready) return;
        if (command.type === 'stop') return this.stop(session);
        if (session.queued > 2 * 1024 * 1024) {
          peer.reject('busy', '输入过快，请重新连接后分段输入。');
          return;
        }
        this.post(session, command);
      },
      detach: () => {
        if (session.peer !== peer) return;
        session.peer = undefined;
        this.post(session, { type: 'bind', generation: 0 });
      },
    };
  }

  private stop(session: Session) {
    if (session.stopping) return;
    session.stopping = true;
    this.post(session, { type: 'stop' });
    const timer = setTimeout(() => session.host.kill('SIGKILL'), 4000);
    timer.unref();
    void session.ended.then(() => clearTimeout(timer));
  }

  stopMember(roomId: string, agentId?: string) {
    for (const session of this.sessions.values()) {
      if (
        session.roomId === roomId &&
        (agentId === undefined || session.agentId === agentId)
      ) {
        this.stop(session);
      }
    }
  }

  /** Lists currently live member PTY sessions without exposing terminal screen contents or tokens. */
  listSessions(): TerminalSessionSummary[] {
    const list: TerminalSessionSummary[] = [];
    for (const session of this.sessions.values()) {
      if (session.stopping) continue;
      list.push({
        sessionId: session.id,
        roomId: session.roomId,
        agentId: session.agentId,
        kind: session.kind,
        attached: Boolean(session.peer),
      });
    }
    return list;
  }

  async onModuleDestroy() {
    this.closing = true;
    const sessions = [...this.sessions.values()];
    for (const session of sessions) this.stop(session);
    await Promise.all(sessions.map((session) => session.ended));
  }
}
