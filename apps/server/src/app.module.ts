import { SnapshotService } from './gateway/snapshot.service';
import { SnapshotController } from './gateway/snapshot.controller';
import { ApprovalService } from './runtime/approval.service';
import { Module } from '@nestjs/common';
import { OfficeGateway } from './gateway/office.gateway';
import { LanAccessService } from './lan/lan-access.service';
import { LanController } from './lan/lan.controller';
import { TerminalGateway } from './terminal/terminal.gateway';
import { TerminalService } from './terminal/terminal.service';
import { MemoryService } from './memory/memory.service';
import { RoomsController } from './rooms/rooms.controller';
import { RoomRecoveryController } from './rooms/room-recovery.controller';
import { RoomsService } from './rooms/rooms.service';
import { RuntimeService } from './runtime/runtime.service';
import { WatchdogService } from './runtime/watchdog.service';
import { WorktreeService } from './runtime/worktree.service';
import { StateStoreService } from './store/state-store.service';
import { ConfigSyncService } from './sync/config-sync.service';
import { WorkflowService } from './workflows/workflow.service';
import { WorkflowsController } from './workflows/workflows.controller';

/**
 * Root NestJS dependency injection module wiring:
 * - Compute-State separated SQLite persistence (`StateStoreService`)
 * - Folder-stored agent long-term memory & self-optimization (`MemoryService`)
 * - Non-destructive managed config sync (`ConfigSyncService`)
 * - Isolated Git worktrees, process watchdog, and dual-CLI runtime (`RuntimeService`)
 * - Optional LAN mobile pairing & PTY/API gateway (`LanAccessService`)
 */
@Module({
  controllers: [
    RoomsController,
    RoomRecoveryController,
    SnapshotController,
    WorkflowsController,
    LanController,
  ],
  providers: [
    StateStoreService,
    SnapshotService,
    OfficeGateway,
    TerminalService,
    TerminalGateway,
    LanAccessService,
    MemoryService,
    ConfigSyncService,
    WorktreeService,
    WatchdogService,
    RoomsService,
    RuntimeService,
    WorkflowService,
    ApprovalService,
  ],
})
export class AppModule {}
