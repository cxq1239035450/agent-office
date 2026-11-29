import { SnapshotService } from './gateway/snapshot.service';
import { SnapshotController } from './gateway/snapshot.controller';
import { ApprovalService } from './runtime/approval.service';
import { Module } from '@nestjs/common';
import { OfficeGateway } from './gateway/office.gateway';
import { MemoryService } from './memory/memory.service';
import { RoomsController } from './rooms/rooms.controller';
import { RoomsService } from './rooms/rooms.service';
import { RuntimeService } from './runtime/runtime.service';
import { WatchdogService } from './runtime/watchdog.service';
import { WorktreeService } from './runtime/worktree.service';
import { StateStoreService } from './store/state-store.service';
import { ConfigSyncService } from './sync/config-sync.service';

/**
 * Root NestJS dependency injection module wiring:
 * - Compute-State separated SQLite persistence (`StateStoreService`)
 * - Folder-stored agent long-term memory & self-optimization (`MemoryService`)
 * - Non-destructive managed config sync (`ConfigSyncService`)
 * - Isolated Git worktrees, process watchdog, and dual-CLI runtime (`RuntimeService`)
 */
@Module({
  controllers: [RoomsController, SnapshotController],
  providers: [
    StateStoreService,
    SnapshotService,
    OfficeGateway,
    MemoryService,
    ConfigSyncService,
    WorktreeService,
    WatchdogService,
    RoomsService,
    RuntimeService,
    ApprovalService,
  ],
})
export class AppModule {}
