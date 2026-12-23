import type { IncomingMessage } from 'node:http';
import { WebSocketGateway, type OnGatewayConnection } from '@nestjs/websockets';
import { WebSocket, type RawData } from 'ws';
import type {
  TerminalAttach,
  TerminalClientMessage,
  TerminalServerMessage,
} from '@agent-office/shared';
import { getTerminalToken, isLoopbackHost } from '../common/local-auth';
import { isAllowedLocalOrigin } from '../gateway/origin-policy';
import { RoomsService } from '../rooms/rooms.service';
import {
  TerminalService,
  type TerminalBinding,
  type TerminalPeer,
} from './terminal.service';

function isWorkbench(req: IncomingMessage) {
  const { host, origin } = req.headers;
  return Boolean(
    origin &&
    isLoopbackHost(host) &&
    isAllowedLocalOrigin(origin) &&
    new URL(origin).host === host,
  );
}

function size(frame: Record<string, unknown>) {
  const { cols, rows } = frame;
  return (
    typeof cols === 'number' &&
    Number.isInteger(cols) &&
    cols >= 2 &&
    cols <= 500 &&
    typeof rows === 'number' &&
    Number.isInteger(rows) &&
    rows >= 1 &&
    rows <= 200
  );
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function valid(frame: unknown): frame is TerminalClientMessage {
  if (!frame || typeof frame !== 'object') return false;
  const data = frame as Record<string, unknown>;
  switch (data.type) {
    case 'attach':
      return (
        identifier(data.roomId) &&
        identifier(data.agentId) &&
        (data.sessionId === undefined || identifier(data.sessionId)) &&
        (data.mode === 'open' || data.mode === 'resume') &&
        (data.kind === 'agent' || data.kind === 'shell') &&
        size(data)
      );
    case 'stop':
      return true;
    case 'resize':
      return size(data);
    case 'input':
      return (
        typeof data.data === 'string' &&
        data.data.length > 0 &&
        data.data.length <= 16384
      );
    default:
      return false;
  }
}

/** Dedicated channel: terminal bytes never enter the broadcast office event stream. */
@WebSocketGateway({
  path: '/ws/terminal',
  maxPayload: 128 * 1024,
  perMessageDeflate: false,
  verifyClient: ({ req }: { req: IncomingMessage }) => isWorkbench(req),
})
export class TerminalGateway implements OnGatewayConnection {
  constructor(
    private readonly rooms: RoomsService,
    private readonly terminals: TerminalService,
  ) {}

  handleConnection(client: WebSocket, req: IncomingMessage) {
    if (!req || !isWorkbench(req)) {
      client.close(1008);
      return;
    }
    let binding: TerminalBinding | undefined;
    const send = (message: TerminalServerMessage) => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (client.bufferedAmount > 2 * 1024 * 1024) {
        // Disconnect a stalled reader. Reattach with a fresh screen instead of dropping bytes.
        client.terminate();
        return;
      }
      client.send(JSON.stringify(message));
      if (message.type === 'exit') client.close(1000);
    };
    const peer: TerminalPeer = {
      send,
      reject(code, message) {
        send({ type: 'error', code, message });
        client.close(code === 'replaced' ? 4009 : 1008);
      },
    };
    const timeout = setTimeout(() => client.close(1008), 5000);
    timeout.unref();
    client.once('close', () => {
      clearTimeout(timeout);
      binding?.detach();
    });
    client.on('message', (data: RawData, isBinary: boolean) => {
      if (client.readyState !== WebSocket.OPEN) return;
      let frame: unknown;
      try {
        if (!isBinary) frame = JSON.parse(data.toString());
      } catch {
        // Never log input, screen data or authentication frames.
      }
      if (!valid(frame)) return peer.reject('invalid', '终端消息格式不正确。');
      if (!binding && frame.type === 'attach') {
        clearTimeout(timeout);
        if (frame.token !== getTerminalToken()) {
          return peer.reject('auth', '连接凭证已过期，请重新连接。');
        }
        binding = this.bind(frame, peer);
        return;
      }
      if (!binding || frame.type === 'attach') {
        return peer.reject('invalid', '请重新连接成员终端。');
      }
      if (frame.type === 'input')
        binding.receive({ type: 'input', data: frame.data });
      else if (frame.type === 'resize')
        binding.receive({ type: 'resize', cols: frame.cols, rows: frame.rows });
      else binding.receive({ type: 'stop' });
    });
  }

  private bind(frame: TerminalAttach, peer: TerminalPeer) {
    let room;
    try {
      room = this.rooms.getRoom(frame.roomId);
    } catch {
      peer.reject('missing', '工作区不存在，请重新选择。');
      return;
    }
    return this.terminals.attach(room, frame, peer);
  }
}
