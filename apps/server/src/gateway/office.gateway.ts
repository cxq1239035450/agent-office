import {
  OnGatewayConnection,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { IncomingMessage } from 'node:http';
import type { OfficeEvent } from '@agent-office/shared';
import type { Server, WebSocket } from 'ws';
import {
  getServerSessionToken,
  isLoopbackHost,
  isLoopbackOrigin,
} from '../common/local-auth';

/**
 * Real-time WebSocket broadcast hub mounted at `/ws/office`.
 * Enforces loopback Host/Origin & session token checks on upgrade,
 * and pushes standardized `OfficeEvent` + `snapshot-invalidated` frames.
 */
@WebSocketGateway({ path: '/ws/office' })
export class OfficeGateway implements OnGatewayConnection {
  @WebSocketServer()
  server!: Server;

  handleConnection(client: WebSocket, req?: IncomingMessage): void {
    if (!req) return;
    if (
      !isLoopbackHost(req.headers.host) ||
      !isLoopbackOrigin(req.headers.origin)
    ) {
      client.close(1008, 'Origin or Host not allowed');
      return;
    }

    const expectedToken = getServerSessionToken();
    let providedToken =
      typeof req.headers['x-agent-office-token'] === 'string'
        ? req.headers['x-agent-office-token']
        : '';
    if (!providedToken && req.url) {
      try {
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');
        providedToken = parsedUrl.searchParams.get('token') ?? '';
      } catch {
        providedToken = '';
      }
    }

    if (providedToken !== expectedToken) {
      client.close(1008, 'Invalid session token');
    }
  }

  invalidate(revision: number): void {
    if (!this.server) return;
    const payload = JSON.stringify({ type: 'snapshot-invalidated', revision });
    this.server.clients.forEach((client) => {
      if (client.readyState === client.OPEN) client.send(payload);
    });
  }

  /** Fan-out an `OfficeEvent` to every open WebSocket subscriber. */
  broadcast(event: OfficeEvent): void {
    if (!this.server) return;
    const payload = JSON.stringify(event);
    this.server.clients.forEach((client: WebSocket) => {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    });
  }
}
