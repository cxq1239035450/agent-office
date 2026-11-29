import 'reflect-metadata';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { RoomsService } from './rooms/rooms.service';
import { ConfigSyncService } from './sync/config-sync.service';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Restrict browser CORS strictly to localhost / loopback origins to block cross-site local port abuse
  app.enableCors({
    origin: (origin, callback) => {
      if (
        !origin ||
        /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)
      ) {
        callback(null, true);
        return;
      }
      callback(new Error('Origin not allowed by Agent Office local security policy'), false);
    },
  });
  app.useWebSocketAdapter(new WsAdapter(app));
  app.enableShutdownHooks();

  const webDistDir = process.env.AGENT_OFFICE_WEB_DIST?.trim();
  if (webDistDir && existsSync(webDistDir)) {
    app.useStaticAssets(webDistDir);
  }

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
  for (const room of app.get(RoomsService).listRooms()) {
    await app.get(ConfigSyncService).syncRoom(room);
  }

  console.log(`Agent Office Server listening on ${serverUrl}`);

  if (typeof process.send === 'function') {
    process.send({
      type: 'agent-office:listening',
      port: boundPort,
      url: serverUrl,
    });
  }

  const gracefulExit = async () => {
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
}

bootstrap();
