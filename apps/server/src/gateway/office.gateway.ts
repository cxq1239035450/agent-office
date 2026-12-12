import { OnModuleDestroy } from '@nestjs/common';
import { WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import type { OfficeEvent } from '@agent-office/shared';
import type { Server, WebSocket } from 'ws';
import { isAllowedLocalOrigin } from './origin-policy';

const DEFAULT_INVALIDATE_COALESCE_MS = 200;

/**
 * Real-time WebSocket broadcast hub mounted at `/ws/office`.
 * Pushes standardized `OfficeEvent` frames to all connected web and desktop clients.
 *
 * Upgrades are refused for non-loopback browser origins (see `isAllowedLocalOrigin`), because
 * CORS does not apply to WebSocket handshakes.
 */
@WebSocketGateway({
  path: '/ws/office',
  verifyClient: (info: { origin?: string }) => isAllowedLocalOrigin(info.origin),
})
export class OfficeGateway implements OnModuleDestroy {
  @WebSocketServer()
  server!: Server;

  /** Window in which bursts of state changes collapse into one `snapshot-invalidated` frame. */
  invalidateCoalesceMs = DEFAULT_INVALIDATE_COALESCE_MS;
  private pendingRevision?: number;
  private invalidateTimer?: NodeJS.Timeout;

  /**
   * Schedules a `snapshot-invalidated` frame. Every store mutation calls this, so frames are
   * coalesced: the first call opens a window and the flush always carries the newest revision,
   * which bounds client refetch latency to one window even under a constant stream of changes.
   */
  invalidate(revision: number): void {
    this.pendingRevision =
      this.pendingRevision === undefined ? revision : Math.max(this.pendingRevision, revision);
    if (this.invalidateTimer) return;
    this.invalidateTimer = setTimeout(() => this.flushInvalidation(), this.invalidateCoalesceMs);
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
