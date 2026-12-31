import 'reflect-metadata';
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { warmCliBinaryCache } from './common/fs-safety';
import { LanAccessService } from './lan/lan-access.service';
import { RuntimeService } from './runtime/runtime.service';
import { RoomsService } from './rooms/rooms.service';
import {
  getServerSessionToken,
  getTerminalToken,
  isLoopbackHost,
  isLoopbackOrigin,
} from './common/local-auth';
import { AppModule } from './app.module';

/** Upper bound for `app.close()` before the process exits anyway (e.g. a hung CLI child). */
const SHUTDOWN_FORCE_EXIT_MS = 8000;

async function bootstrap() {
  const cliWarmup = warmCliBinaryCache();
  const sessionToken = getServerSessionToken();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Browser preconnects have no HTTP request. Release those sockets when
    // the desktop host shuts down, after Nest has run the shutdown hooks.
    forceCloseConnections: true,
  });
  // Restrict browser CORS strictly to localhost / loopback origins to block cross-site local port abuse
  app.enableCors({
    origin: (origin, callback) => {
      if (!origin || isLoopbackOrigin(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    allowedHeaders: ['Content-Type', 'X-Agent-Office-Token'],
  });

  // Enforce DNS-rebinding Host check, Origin/Referer loopback check, and mutating API session token
  app.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const rejectJson = (status: number, message: string) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ message }));
    };

    if (!isLoopbackHost(req.headers.host)) {
      rejectJson(403, 'Forbidden Host header');
      return;
    }
    const refererHeader = Array.isArray(req.headers.referer)
      ? req.headers.referer[0]
      : req.headers.referer;
    if (
      !isLoopbackOrigin(req.headers.origin) ||
      !isLoopbackOrigin(refererHeader)
    ) {
      rejectJson(403, 'Forbidden cross-origin request');
      return;
    }
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = (req.url ?? '/').split('?')[0];
    const isMutatingApi =
      (pathname === '/api' || pathname.startsWith('/api/')) &&
      (method === 'POST' ||
        method === 'PUT' ||
        method === 'PATCH' ||
        method === 'DELETE');
    if (isMutatingApi) {
      const rawToken = req.headers['x-agent-office-token'];
      const token = Array.isArray(rawToken) ? rawToken[0] : rawToken;
      if (token !== sessionToken) {
        rejectJson(401, 'Missing or invalid X-Agent-Office-Token');
        return;
      }
    }
    next();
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
  // Per-room failures are caught and reported inside RoomsService so one bad folder cannot abort startup.
  await app.get(RoomsService).refreshConfigSync();
  // Reserve FIFO slots now. Slow Git checkouts must not delay the desktop readiness handshake.
  void app
    .get(RuntimeService)
    .restoreQueuedTasks(app.get(RoomsService).listRooms())
    .catch((error: unknown) => console.error('无法恢复任务队列', error));

  const lanAutoEnable =
    process.env.AGENT_OFFICE_LAN === '1' ||
    process.env.AGENT_OFFICE_LAN === 'true';
  await app.get(LanAccessService).configureLocalBackend(boundPort, {
    webDistDir,
    autoEnable: lanAutoEnable,
    fixedPin: process.env.AGENT_OFFICE_LAN_PIN,
  });

  console.log(`Agent Office Server listening on ${serverUrl}`);
  if (lanAutoEnable) {
    const lanStatus = app.get(LanAccessService).getStatus();
    if (lanStatus.enabled && lanStatus.port) {
      // Never print PIN or pairing URL secrets to stdout logs.
      console.log(
        `Agent Office LAN mobile gateway active on port ${lanStatus.port} (scan QR in local workbench)`,
      );
    }
  }

  if (typeof process.send === 'function') {
    process.send({
      type: 'agent-office:listening',
      ...(process.env.AGENT_OFFICE_ELECTRON_HOST === '1'
        ? { terminalToken: getTerminalToken() }
        : {}),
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
