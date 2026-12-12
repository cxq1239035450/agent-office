import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { RoomsService } from './rooms.service';

/** Recovery requests select a known folder by its opaque key, never by a client-supplied path. */
@Controller('api/room-recovery')
export class RoomRecoveryController {
  constructor(private readonly rooms: RoomsService) {}

  @Get()
  list() {
    return this.rooms.listRoomRecovery();
  }

  @Post(':key/retry')
  retry(@Param('key') key: string) {
    return this.rooms.retryRoom(key);
  }

  @Post(':key/restore')
  restore(@Param('key') key: string, @Body() body: { backupId: string }) {
    return this.rooms.restoreRoom(key, body?.backupId);
  }
}
