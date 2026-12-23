import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import type {
  LanAccessStatus,
  TerminalSessionSummary,
} from '@agent-office/shared';
import { getServerSessionToken } from '../common/local-auth';
import { TerminalService } from '../terminal/terminal.service';
import { LanAccessService } from './lan-access.service';

export class EnableLanDto {
  @IsOptional()
  @IsInt()
  @Min(1024)
  @Max(65535)
  port?: number;
}

/**
 * Host-loopback endpoints for managing LAN mobile access (`/api/lan/*`)
 * and inspecting running member PTY sessions (`/api/terminals`).
 *
 * Note: On the `0.0.0.0` LAN gateway socket, `/api/lan/status`, `/enable`, `/disable`,
 * `/rotate`, and `/devices/*` are blocked before reaching NestJS so only the local desktop
 * user can view pairing secrets or change network exposure.
 */
@Controller('api')
export class LanController {
  constructor(
    private readonly lanService: LanAccessService,
    private readonly terminalService: TerminalService,
  ) {}

  /** Read-only status of active member PTY terminals across workspaces. */
  @Get('terminals')
  listActiveTerminals(): TerminalSessionSummary[] {
    return this.terminalService.listSessions();
  }

  /** Host-only check requiring the local session token so PINs are not exposed to tokenless GETs. */
  @Get('lan/status')
  getLanStatus(
    @Headers('x-agent-office-token') token?: string,
  ): LanAccessStatus {
    if (token !== getServerSessionToken()) {
      throw new UnauthorizedException(
        'Missing or invalid X-Agent-Office-Token',
      );
    }
    return this.lanService.getStatus();
  }

  @Get('lan/session')
  getLocalSession() {
    return {
      lanMode: false,
      authenticated: true,
    };
  }

  @Post('lan/enable')
  enableLan(@Body() dto?: EnableLanDto): Promise<LanAccessStatus> {
    return this.lanService.enable(dto?.port);
  }

  @Post('lan/disable')
  disableLan(): Promise<LanAccessStatus> {
    return this.lanService.disable();
  }

  @Post('lan/rotate')
  rotateLanCredentials(): LanAccessStatus {
    return this.lanService.rotateCredentials();
  }

  @Delete('lan/devices/:deviceId')
  revokeDevice(@Param('deviceId') deviceId: string): LanAccessStatus {
    return this.lanService.revokeDevice(deviceId);
  }
}
