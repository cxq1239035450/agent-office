import { OnModuleDestroy } from '@nestjs/common';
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
import { isAllowedLocalOrigin } from './origin-policy';

const DEFAULT_INVALIDATE_COALESCE_MS = 200;

/**
 * Real-time WebSocket broadcast hub mounted at `/ws/office`.
 * Pushes standardized `OfficeEvent` + `snapshot-invalidated` frames to all connected web and
 * desktop clients.
 *
 * Upgrades are refused for non-loopback browser origins (see `isAllowedLocalOrigin`), because
 * CORS does not apply to WebSocket handshakes. Accepted connections are additionally closed
 * unless the Host header is loopback and the session token matches.
 */
@WebSocketGateway({
  path: '/ws/office',
  verifyClient: (info: { origin?: string }) =>
    isAllowedLocalOrigin(info.origin),
})
export class OfficeGateway implements OnGatewayConnection, OnModuleDestroy {
  @WebSocketServer()
  server!: Server;

  /** Window in which bursts of state changes collapse into one `snapshot-invalidated` frame. */
  invalidateCoalesceMs = DEFAULT_INVALIDATE_COALESCE_MS;
  private pendingRevision?: number;
  private invalidateTimer?: NodeJS.Timeout;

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

  /**
   * Schedules a `snapshot-invalidated` frame. Every store mutation calls this, so frames are
   * coalesced: the first call opens a window and the flush always carries the newest revision,
   * which bounds client refetch latency to one window even under a constant stream of changes.
   */
  invalidate(revision: number): void {
    this.pendingRevision =
      this.pendingRevision === undefined
        ? revision
        : Math.max(this.pendingRevision, revision);
    if (this.invalidateTimer) return;
    this.invalidateTimer = setTimeout(
      () => this.flushInvalidation(),
      this.invalidateCoalesceMs,
    );
    this.invalidateTimer.unref?.();
  }

  /** Immediately sends any pending invalidation (used on shutdown and by tests). */
  flushInvalidation(): void {
    if (this.invalidateTimer) {
      clearTimeout(this.invalidateTimer);
      this.invalidateTimer = undefined;
    }
    const revision = this.pendingRevision;
    this.pendingRevision = undefined;
    if (revision === undefined || !this.server) return;
    this.sendToAll(JSON.stringify({ type: 'snapshot-invalidated', revision }));
  }

  /** Fan-out an `OfficeEvent` to every open WebSocket subscriber. */
  broadcast(event: OfficeEvent): void {
    if (!this.server) return;
    this.sendToAll(JSON.stringify(event));
  }

  onModuleDestroy(): void {
    if (this.invalidateTimer) {
      clearTimeout(this.invalidateTimer);
      this.invalidateTimer = undefined;
    }
    this.pendingRevision = undefined;
  }

  private sendToAll(payload: string): void {
    this.server.clients.forEach((client: WebSocket) => {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    });
  }
}
