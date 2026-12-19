import { Controller, Get } from '@nestjs/common';
import { SnapshotService } from './snapshot.service';
/** Single reconnect endpoint for rooms, tasks, approvals, and member states. */
@Controller('api/snapshot')
export class SnapshotController {
  constructor(private readonly snapshots: SnapshotService) {}
  @Get() getSnapshot() {
    return this.snapshots.getSnapshot();
  }
}
