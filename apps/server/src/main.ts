import 'reflect-metadata';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { warmCliBinaryCache } from './common/fs-safety';
import { isAllowedLocalOrigin } from './gateway/origin-policy';
import { RoomsService } from './rooms/rooms.service';
import { ConfigSyncService } from './sync/config-sync.service';
import { AppModule } from './app.module';

/** Upper bound for `app.close()` before the process exits anyway (e.g. a hung CLI child). */
const SHUTDOWN_FORCE_EXIT_MS = 8000;

async function bootstrap() {
  const cliWarmup = warmCliBinaryCache();
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // CORS alone only hides responses; foreign origins are refused before any handler runs so
  // cross-site "simple" requests cannot trigger local side effects.
  app.use(
    (
      req: { headers: { origin?: string } },
      res: { status(code: number): { json(body: unknown): void } },
      next: () => void,
    ) => {
      const origin = req.headers.origin;
      if (origin !== undefined && !isAllowedLocalOrigin(origin)) {
        res.status(403).json({
          statusCode: 403,
          message: 'Origin not allowed by Agent Office local security policy',
        });
        return;
      }
      next();
    },
  );
  app.enableCors({
    origin: (origin, callback) => callback(null, isAllowedLocalOrigin(origin)),
  });
  // forbidNonWhitelisted stays off: older web/MCP clients may send extra fields, which are dropped.
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useWebSocketAdapter(new WsAdapter(app));
  app.enableShutdownHooks();

  const webDistDir = process.env.AGENT_OFFICE_WEB_DIST?.trim();
  if (webDistDir && existsSync(webDistDir)) {
    app.useStaticAssets(webDistDir);
  }

  await cliWarmup;
  const requestedPort = Number(process.env.PORT ?? 3001);
  await app.listen(requestedPort, '127.0.0.1');

  const addr = app.getHttpServer().address() as AddressInfo | string | null;
  const boundPort =
    typeof addr === 'object' && addr ? addr.port : requestedPort;
  const serverUrl = `http://127.0.0.1:${boundPort}`;

  process.env.PORT = String(boundPort);
  if (!process.env.AGENT_OFFICE_SERVER_URL) {
    process.env.AGENT_OFFICE_SERVER_URL = serverUrl;
  }

  // Initialization may have generated port 0 or a previous desktop port. Refresh before readiness.
  // One unreadable or read-only room folder must not keep the whole office from starting.
  const configSync = app.get(ConfigSyncService);
  for (const room of app.get(RoomsService).listRooms()) {
    try {
      await configSync.syncRoom(room);
    } catch (err) {
      console.error(
        `Failed to sync managed configs for room ${room.id} (${room.folderPath}):`,
        err,
      );
    }
  }

  console.log(`Agent Office Server listening on ${serverUrl}`);

  if (typeof process.send === 'function') {
    process.send({
      type: 'agent-office:listening',
      port: boundPort,
      url: serverUrl,
    });
  }

  let shuttingDown = false;
  const gracefulExit = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => process.exit(0), SHUTDOWN_FORCE_EXIT_MS).unref();
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGTERM', gracefulExit);
  process.on('SIGINT', gracefulExit);
  process.on('message', (msg: unknown) => {
    if (
      msg &&
      typeof msg === 'object' &&
      (msg as { type?: string }).type === 'agent-office:shutdown'
    ) {
      void gracefulExit();
    }
  });
  // The IPC channel closes when the Electron host dies without sending a shutdown message;
  // without this the embedded server would linger and keep its port and SQLite file locked.
  if (process.env.AGENT_OFFICE_ELECTRON_HOST === '1') {
    process.on('disconnect', () => {
      void gracefulExit();
    });
  }
}

bootstrap().catch((err) => {
  console.error('Agent Office Server failed to start:', err);
  process.exit(1);
});
