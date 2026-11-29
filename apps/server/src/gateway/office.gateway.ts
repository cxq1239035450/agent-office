import { WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import type { OfficeEvent } from '@agent-office/shared';
import type { Server, WebSocket } from 'ws';

/**
 * Real-time WebSocket broadcast hub mounted at `/ws/office`.
 * Pushes standardized `OfficeEvent` frames to all connected web and desktop clients.
 */
@WebSocketGateway({ path: '/ws/office' })
export class OfficeGateway {
  @WebSocketServer()
  server!: Server;

  invalidate(revision: number): void {
    if (!this.server) return;
    const payload = JSON.stringify({type: 'snapshot-invalidated', revision});
    this.server.clients.forEach(client => { if (client.readyState === client.OPEN) client.send(payload); });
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
