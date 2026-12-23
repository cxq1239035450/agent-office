import {
  BadRequestException,
  Injectable,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type {
  LanAccessStatus,
  LanPairedDevice,
  LanPairRequest,
  LanPairResponse,
  LanSessionStatus,
} from '@agent-office/shared';
import { assertPathInsideRoot } from '../common/fs-safety';
import { getServerSessionToken, getTerminalToken } from '../common/local-auth';
import { discoverLanAddresses, isPrivateNetworkAddress } from './lan-network';

const DEFAULT_LAN_PORT = 3100;
const LAN_COOKIE_NAME = 'ao_lan_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PAIRED_DEVICES = 16;
const MAX_PAIR_BODY_BYTES = 8 * 1024;
const RATE_WINDOW_MS = 60 * 1000;
const MAX_ATTEMPTS_PER_WINDOW = 5;
const MAX_TOTAL_PIN_FAILURES_BEFORE_ROTATE = 10;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

interface PairedSession {
  id: string;
  cookieHash: Buffer;
  csrfToken: string;
  deviceLabel: string;
  remoteAddress: string;
  pairedAt: string;
  lastSeenAt: string;
  lastSeenMs: number;
  sockets: Set<WebSocket>;
}

function sha256(input: string): Buffer {
  return createHash('sha256').update(input, 'utf8').digest();
}

function safeEqualText(a: string, b: string): boolean {
  if (!a || !b) return false;
  return timingSafeEqual(sha256(a), sha256(b));
}

function parseCookies(
  cookieHeader: string | undefined,
): Record<string, string> {
  if (!cookieHeader) return {};
  const out: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function cleanRemoteIp(addr: string | undefined): string {
  if (!addr) return 'unknown';
  return addr.startsWith('::ffff:') ? addr.slice('::ffff:'.length) : addr;
}

function summarizeDeviceLabel(
  requested: string | undefined,
  userAgent: string | undefined,
): string {
  const custom = requested
    ?.trim()
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 48);
  if (custom) return custom;
  const ua = userAgent ?? '';
  const os = /iPhone/i.test(ua)
    ? 'iPhone'
    : /iPad/i.test(ua)
      ? 'iPad'
      : /Android/i.test(ua)
        ? 'Android'
        : /Macintosh/i.test(ua)
          ? 'Mac'
          : /Windows/i.test(ua)
            ? 'Windows'
            : '移动设备';
  const browser = /MicroMessenger/i.test(ua)
    ? '微信'
    : /EdgA|EdgiOS|Edg\//i.test(ua)
      ? 'Edge'
      : /CriOS|Chrome\//i.test(ua)
        ? 'Chrome'
        : /Safari\//i.test(ua)
          ? 'Safari'
          : '浏览器';
  return `${os} · ${browser}`;
}

function sameHostOrigin(
  originOrReferer: string | undefined,
  hostHeader: string | undefined,
): boolean {
  if (!originOrReferer) return true;
  if (!hostHeader) return false;
  try {
    return (
      new URL(originOrReferer).host.toLowerCase() ===
      hostHeader.trim().toLowerCase()
    );
  } catch {
    return false;
  }
}

/**
 * Self-contained LAN pairing & reverse-proxy gateway (`0.0.0.0:<lanPort>`).
 *
 * Security invariants:
 * - Disabled by default; the main NestJS server remains strictly bound to `127.0.0.1`.
 * - Only private/LAN/Tailscale source IPs are accepted (`isPrivateNetworkAddress`).
 * - Remote clients never receive the host's `sessionToken` or `desktopTerminalToken`;
 *   instead they authenticate via QR `pairKey` or 6-digit `pin` to obtain a revocable
 *   `HttpOnly` cookie (`ao_lan_session`) + per-device `csrfToken`.
 * - Disabling LAN access or revoking a device immediately closes its active sockets and PTY bridges.
 */
@Injectable()
export class LanAccessService implements OnModuleDestroy {
  private localBackendPort = 0;
  private staticWebDir?: string;
  private explicitWebDist = false;
  private viteDevPort = Number(process.env.AGENT_OFFICE_VITE_PORT ?? 5173);
  private viteProbeCache?: { alive: boolean; expiresAt: number };

  private server: HttpServer | null = null;
  private wss: WebSocketServer | null = null;
  private rawSockets = new Set<Socket>();
  private boundPort: number | null = null;

  private pin: string | null = null;
  private pairKey: string | null = null;
  private fixedPin?: string;

  private readonly sessions = new Map<string, PairedSession>();
  private readonly attemptsByIp = new Map<string, number[]>();
  private cumulativePinFailures = 0;

  /** Configures the loopback NestJS target after `app.listen(..., '127.0.0.1')` completes. */
  async configureLocalBackend(
    localPort: number,
    options?: {
      webDistDir?: string;
      autoEnable?: boolean;
      preferredPort?: number;
      fixedPin?: string;
    },
  ): Promise<void> {
    this.localBackendPort = localPort;
    const explicit = options?.webDistDir?.trim();
    this.explicitWebDist = Boolean(explicit && existsSync(explicit));
    const candidateDist =
      explicit || resolve(__dirname, '..', '..', '..', 'web', 'dist');
    if (existsSync(candidateDist)) {
      this.staticWebDir = candidateDist;
    }
    if (options?.fixedPin && /^\d{6}$/.test(options.fixedPin.trim())) {
      this.fixedPin = options.fixedPin.trim();
    }
    if (options?.autoEnable) {
      await this.enable(options.preferredPort);
    }
  }

  getStatus(): LanAccessStatus {
    this.pruneExpiredSessions();
    const enabled = Boolean(this.server && this.boundPort && this.pairKey);
    const addresses =
      enabled && this.boundPort && this.pairKey
        ? discoverLanAddresses(this.boundPort, this.pairKey)
        : [];
    const devices: LanPairedDevice[] = [...this.sessions.values()]
      .sort((a, b) => b.lastSeenMs - a.lastSeenMs)
      .map((s) => ({
        id: s.id,
        deviceLabel: s.deviceLabel,
        remoteAddress: s.remoteAddress,
        pairedAt: s.pairedAt,
        lastSeenAt: s.lastSeenAt,
      }));
    return {
      enabled,
      port: enabled ? this.boundPort : null,
      pin: enabled ? this.pin : null,
      addresses,
      devices,
    };
  }

  async enable(requestedPort?: number): Promise<LanAccessStatus> {
    if (!this.localBackendPort) {
      throw new BadRequestException(
        '本地主服务端口尚未就绪，暂时无法开启局域网网关。',
      );
    }
    if (
      requestedPort !== undefined &&
      (!Number.isInteger(requestedPort) ||
        requestedPort < 0 ||
        (requestedPort > 0 && requestedPort < 1024) ||
        requestedPort > 65535)
    ) {
      throw new BadRequestException('局域网监听端口需在 1024–65535 之间。');
    }

    if (this.server && this.boundPort) {
      if (!requestedPort || requestedPort === this.boundPort) {
        return this.getStatus();
      }
      await this.disable();
    }

    this.generateFreshCredentials();

    const rawEnvPort = process.env.AGENT_OFFICE_LAN_PORT?.trim();
    const envPort = rawEnvPort ? Number(rawEnvPort) : NaN;
    const preferred =
      requestedPort !== undefined
        ? requestedPort
        : Number.isInteger(envPort) &&
            (envPort === 0 || (envPort >= 1024 && envPort <= 65535))
          ? envPort
          : DEFAULT_LAN_PORT;

    try {
      await this.startServer(preferred);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EADDRINUSE' && requestedPort === undefined) {
        // Preferred default port is busy; fall back to an OS-assigned ephemeral port.
        await this.startServer(0);
      } else {
        this.pin = null;
        this.pairKey = null;
        throw new BadRequestException(
          code === 'EADDRINUSE'
            ? `端口 ${preferred} 已被其他程序占用，请更换端口后重试。`
            : `开启局域网监听失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return this.getStatus();
  }

  async disable(): Promise<LanAccessStatus> {
    this.revokeAllSessions('LAN gateway disabled');
    this.pin = null;
    this.pairKey = null;
    this.attemptsByIp.clear();
    this.cumulativePinFailures = 0;

    const wss = this.wss;
    const srv = this.server;
    this.wss = null;
    this.server = null;
    this.boundPort = null;

    if (wss) {
      for (const client of wss.clients) {
        try {
          client.close(1008, 'LAN disabled');
        } catch {
          client.terminate();
        }
      }
      wss.close();
    }
    for (const sock of this.rawSockets) {
      sock.destroy();
    }
    this.rawSockets.clear();

    if (srv) {
      await new Promise<void>((done) => {
        srv.close(() => done());
      });
    }
    return this.getStatus();
  }

  rotateCredentials(): LanAccessStatus {
    this.revokeAllSessions('Credentials rotated');
    this.attemptsByIp.clear();
    this.cumulativePinFailures = 0;
    if (this.server && this.boundPort) {
      this.generateFreshCredentials();
    }
    return this.getStatus();
  }

  revokeDevice(deviceId: string): LanAccessStatus {
    const session = this.sessions.get(deviceId);
    if (session) {
      this.sessions.delete(deviceId);
      this.closeSessionSockets(session, 'Device access revoked');
    }
    return this.getStatus();
  }

  async onModuleDestroy(): Promise<void> {
    await this.disable();
  }

  private generateFreshCredentials(): void {
    this.pin = this.fixedPin ?? String(randomInt(100_000, 1_000_000));
    this.pairKey = randomBytes(12).toString('hex');
  }

  private closeSessionSockets(session: PairedSession, reason: string): void {
    for (const ws of session.sockets) {
      try {
        ws.close(1008, reason);
      } catch {
        ws.terminate();
      }
    }
    session.sockets.clear();
  }

  private revokeAllSessions(reason: string): void {
    for (const session of this.sessions.values()) {
      this.closeSessionSockets(session, reason);
    }
    this.sessions.clear();
  }

  private pruneExpiredSessions(): void {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, session] of this.sessions) {
      if (session.lastSeenMs < cutoff) {
        this.sessions.delete(id);
        this.closeSessionSockets(session, 'Session expired');
      }
    }
  }

  private authenticateCookie(req: IncomingMessage): PairedSession | null {
    this.pruneExpiredSessions();
    const cookies = parseCookies(
      Array.isArray(req.headers.cookie)
        ? req.headers.cookie.join('; ')
        : req.headers.cookie,
    );
    const raw = cookies[LAN_COOKIE_NAME];
    if (!raw || raw.length < 32) return null;
    const candidateHash = sha256(raw);
    for (const session of this.sessions.values()) {
      if (timingSafeEqual(session.cookieHash, candidateHash)) {
        session.lastSeenMs = Date.now();
        session.lastSeenAt = new Date(session.lastSeenMs).toISOString();
        return session;
      }
    }
    return null;
  }

  private isRateLimited(ip: string): boolean {
    const now = Date.now();
    const recent = (this.attemptsByIp.get(ip) ?? []).filter(
      (t) => now - t < RATE_WINDOW_MS,
    );
    if (recent.length >= MAX_ATTEMPTS_PER_WINDOW) {
      this.attemptsByIp.set(ip, recent);
      return true;
    }
    return false;
  }

  private recordFailedAttempt(ip: string): void {
    const now = Date.now();
    const recent = (this.attemptsByIp.get(ip) ?? []).filter(
      (t) => now - t < RATE_WINDOW_MS,
    );
    recent.push(now);
    this.attemptsByIp.set(ip, recent);
    this.cumulativePinFailures += 1;
    if (
      !this.fixedPin &&
      this.cumulativePinFailures >= MAX_TOTAL_PIN_FAILURES_BEFORE_ROTATE
    ) {
      // Rotate PIN & QR key automatically if someone attempts sustained guessing.
      this.generateFreshCredentials();
      this.cumulativePinFailures = 0;
    }
  }

  private startServer(port: number): Promise<void> {
    return new Promise((resolveListen, rejectListen) => {
      const httpServer = createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      const wsServer = new WebSocketServer({
        noServer: true,
        maxPayload: 128 * 1024,
        perMessageDeflate: false,
      });

      httpServer.on('connection', (socket) => {
        this.rawSockets.add(socket);
        socket.on('close', () => this.rawSockets.delete(socket));
      });

      httpServer.on('upgrade', (req, socket, head) => {
        this.handleWsUpgrade(wsServer, req, socket as Socket, head);
      });

      const onError = (err: Error) => {
        httpServer.removeListener('listening', onListening);
        try {
          wsServer.close();
          httpServer.close();
        } catch {
          // ignore cleanup failure
        }
        rejectListen(err);
      };

      const onListening = () => {
        httpServer.removeListener('error', onError);
        const addr = httpServer.address() as AddressInfo | null;
        this.server = httpServer;
        this.wss = wsServer;
        this.boundPort = addr ? addr.port : port;
        resolveListen();
      };

      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(port, '0.0.0.0');
    });
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    if (res.headersSent) return;
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        res.setHeader(k, v);
      }
    }
    res.end(JSON.stringify(payload));
  }

  private async readBoundedJson(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolveBody, rejectBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_PAIR_BODY_BYTES) {
          rejectBody(new Error('PAYLOAD_TOO_LARGE'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (chunks.length === 0) {
          resolveBody({});
          return;
        }
        try {
          resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          rejectBody(new Error('INVALID_JSON'));
        }
      });
      req.on('error', rejectBody);
    });
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!isPrivateNetworkAddress(req.socket.remoteAddress)) {
      this.sendJson(res, 403, {
        message: '仅允许局域网或内网设备访问 Agent Office。',
      });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0];
    const isMutating =
      method === 'POST' ||
      method === 'PUT' ||
      method === 'PATCH' ||
      method === 'DELETE';

    const originHeader = Array.isArray(req.headers.origin)
      ? req.headers.origin[0]
      : req.headers.origin;
    const refererHeader = Array.isArray(req.headers.referer)
      ? req.headers.referer[0]
      : req.headers.referer;

    if (
      isMutating &&
      (!sameHostOrigin(originHeader, req.headers.host) ||
        !sameHostOrigin(refererHeader, req.headers.host))
    ) {
      this.sendJson(res, 403, { message: '拒绝跨站点局域网请求。' });
      return;
    }

    // 1. LAN pairing & session endpoints allowed directly on the LAN listener
    if (pathname === '/api/lan/session' && method === 'GET') {
      const session = this.authenticateCookie(req);
      const body: LanSessionStatus = session
        ? {
            lanMode: true,
            authenticated: true,
            csrfToken: session.csrfToken,
            deviceLabel: session.deviceLabel,
          }
        : { lanMode: true, authenticated: false };
      this.sendJson(res, 200, body);
      return;
    }

    if (pathname === '/api/lan/pair' && method === 'POST') {
      await this.handlePairRequest(req, res);
      return;
    }

    if (pathname === '/api/lan/logout' && method === 'POST') {
      const session = this.authenticateCookie(req);
      if (session) {
        this.sessions.delete(session.id);
        this.closeSessionSockets(session, 'Logged out');
      }
      this.sendJson(
        res,
        200,
        { ok: true },
        {
          'Set-Cookie': `${LAN_COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`,
        },
      );
      return;
    }

    // Block all host-only LAN administration endpoints on the 0.0.0.0 socket
    if (pathname === '/api/lan' || pathname.startsWith('/api/lan/')) {
      this.sendJson(res, 403, {
        message: '局域网开关与配对码仅允许在主机本机工作台管理。',
      });
      return;
    }

    // 2. Authenticated /api/* proxy to 127.0.0.1:<localBackendPort>
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      const session = this.authenticateCookie(req);
      if (!session) {
        this.sendJson(res, 401, {
          message: '请先在手机端扫码或输入 6 位配对码完成授权。',
        });
        return;
      }
      if (isMutating) {
        const headerToken = Array.isArray(req.headers['x-agent-office-token'])
          ? req.headers['x-agent-office-token'][0]
          : req.headers['x-agent-office-token'];
        if (!headerToken || !safeEqualText(headerToken, session.csrfToken)) {
          this.sendJson(res, 401, {
            message: '设备会话校验令牌无效，请刷新页面重试。',
          });
          return;
        }
      }
      this.proxyApiToLocalBackend(req, res, session);
      return;
    }

    // 3. Frontend UI assets (GET / HEAD only)
    if (method !== 'GET' && method !== 'HEAD') {
      this.sendJson(res, 405, { message: 'Method Not Allowed' });
      return;
    }
    await this.serveFrontendAsset(req, res, pathname, rawUrl);
  }

  private async handlePairRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const remoteIp = cleanRemoteIp(req.socket.remoteAddress);
    if (this.isRateLimited(remoteIp)) {
      this.sendJson(res, 429, {
        message: '配对尝试过于频繁，请 1 分钟后再试，或在电脑端刷新配对码。',
      });
      return;
    }

    let rawBody: unknown;
    try {
      rawBody = await this.readBoundedJson(req);
    } catch (err) {
      const status =
        err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      this.sendJson(res, status, { message: '配对请求格式无效。' });
      return;
    }

    const body = (
      rawBody && typeof rawBody === 'object' ? rawBody : {}
    ) as LanPairRequest;
    const candidateKey =
      typeof body.pairKey === 'string' ? body.pairKey.trim() : '';
    const candidatePin = typeof body.pin === 'string' ? body.pin.trim() : '';

    const keyMatched =
      Boolean(this.pairKey && candidateKey) &&
      safeEqualText(candidateKey, this.pairKey!);
    const pinMatched =
      Boolean(this.pin && candidatePin) &&
      safeEqualText(candidatePin, this.pin!);

    if (!keyMatched && !pinMatched) {
      this.recordFailedAttempt(remoteIp);
      this.sendJson(res, 401, {
        message: candidateKey
          ? '二维码配对链接已过期，请在电脑端重新扫码或输入最新 6 位配对码。'
          : '6 位配对码不正确，请核对电脑端显示的最新配对码。',
      });
      return;
    }

    this.attemptsByIp.delete(remoteIp);

    // Evict oldest session if cap reached
    this.pruneExpiredSessions();
    if (this.sessions.size >= MAX_PAIRED_DEVICES) {
      const oldest = [...this.sessions.values()].sort(
        (a, b) => a.lastSeenMs - b.lastSeenMs,
      )[0];
      if (oldest) {
        this.sessions.delete(oldest.id);
        this.closeSessionSockets(oldest, 'Replaced by newer paired device');
      }
    }

    const cookieSecret = randomBytes(32).toString('hex');
    const csrfToken = randomBytes(24).toString('hex');
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const ua = Array.isArray(req.headers['user-agent'])
      ? req.headers['user-agent'][0]
      : req.headers['user-agent'];
    const session: PairedSession = {
      id: randomUUID(),
      cookieHash: sha256(cookieSecret),
      csrfToken,
      deviceLabel: summarizeDeviceLabel(body.deviceLabel, ua),
      remoteAddress: remoteIp,
      pairedAt: nowIso,
      lastSeenAt: nowIso,
      lastSeenMs: nowMs,
      sockets: new Set(),
    };
    this.sessions.set(session.id, session);

    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    const response: LanPairResponse = {
      ok: true,
      csrfToken,
      deviceId: session.id,
    };
    this.sendJson(res, 200, response, {
      'Set-Cookie': `${LAN_COOKIE_NAME}=${cookieSecret}; HttpOnly; Path=/; Max-Age=${maxAgeSec}; SameSite=Lax`,
    });
  }

  private proxyApiToLocalBackend(
    req: IncomingMessage,
    res: ServerResponse,
    session: PairedSession,
  ): void {
    const rawUrl = req.url ?? '/api/health';
    const pathname = rawUrl.split('?')[0];
    const localHost = `127.0.0.1:${this.localBackendPort}`;
    const localOrigin = `http://${localHost}`;

    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'origin' ||
        lower === 'referer' ||
        lower === 'cookie' ||
        lower === 'x-agent-office-token' ||
        lower === 'connection'
      ) {
        continue;
      }
      headers[k] = v;
    }
    headers['host'] = localHost;
    headers['origin'] = localOrigin;
    headers['referer'] = `${localOrigin}/`;
    headers['x-agent-office-token'] = getServerSessionToken();

    const upstream = httpRequest(
      {
        hostname: '127.0.0.1',
        port: this.localBackendPort,
        path: rawUrl,
        method: req.method,
        headers,
      },
      (upRes) => {
        if (pathname === '/api/health') {
          // Never expose the host's loopback sessionToken across Wi-Fi; substitute device csrfToken.
          const chunks: Buffer[] = [];
          upRes.on('data', (c: Buffer) => chunks.push(c));
          upRes.on('end', () => {
            const rawText = Buffer.concat(chunks).toString('utf8');
            try {
              const parsed = JSON.parse(rawText) as Record<string, unknown>;
              if (
                parsed &&
                typeof parsed === 'object' &&
                'sessionToken' in parsed
              ) {
                parsed.sessionToken = session.csrfToken;
              }
              this.sendJson(res, upRes.statusCode ?? 200, parsed);
            } catch {
              res.statusCode = upRes.statusCode ?? 500;
              res.end(rawText);
            }
          });
          return;
        }

        res.statusCode = upRes.statusCode ?? 502;
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (v !== undefined && k.toLowerCase() !== 'transfer-encoding') {
            res.setHeader(k, v);
          }
        }
        upRes.pipe(res);
      },
    );

    upstream.on('error', () => {
      this.sendJson(res, 502, { message: '无法连接本地 Agent Office 服务。' });
    });

    req.pipe(upstream);
  }

  private checkViteDevAlive(): Promise<boolean> {
    const now = Date.now();
    if (this.viteProbeCache && now < this.viteProbeCache.expiresAt) {
      return Promise.resolve(this.viteProbeCache.alive);
    }
    return new Promise((done) => {
      let settled = false;
      const finish = (alive: boolean) => {
        if (settled) return;
        settled = true;
        this.viteProbeCache = { alive, expiresAt: Date.now() + 8000 };
        done(alive);
      };
      const probe = httpRequest(
        {
          hostname: '127.0.0.1',
          port: this.viteDevPort,
          path: '/',
          method: 'HEAD',
          timeout: 300,
          headers: { host: `127.0.0.1:${this.viteDevPort}` },
        },
        (probeRes) => {
          probeRes.resume();
          finish((probeRes.statusCode ?? 500) < 500);
        },
      );
      probe.on('timeout', () => {
        probe.destroy();
        finish(false);
      });
      probe.on('error', () => finish(false));
      probe.end();
    });
  }

  private async serveFrontendAsset(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    rawUrl: string,
  ): Promise<void> {
    const preferStaticOnly =
      this.explicitWebDist || process.env.AGENT_OFFICE_ELECTRON_HOST === '1';
    if (preferStaticOnly && this.staticWebDir) {
      await this.serveFromStaticDir(
        res,
        this.staticWebDir,
        pathname,
        req.method === 'HEAD',
      );
      return;
    }

    const useVite = await this.checkViteDevAlive();
    if (!useVite) {
      if (this.staticWebDir && existsSync(this.staticWebDir)) {
        await this.serveFromStaticDir(
          res,
          this.staticWebDir,
          pathname,
          req.method === 'HEAD',
        );
        return;
      }
      res.statusCode = 503;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        '<!doctype html><meta charset="utf-8"><title>Agent Office</title>' +
          '<body style="font-family:sans-serif;padding:24px;color:#212224">' +
          '<h2>前端界面尚未构建或启动</h2>' +
          '<p>请在主机运行 <code>pnpm dev</code> 或先执行 <code>pnpm --filter @agent-office/web build</code>。</p></body>',
      );
      return;
    }

    const viteHost = `127.0.0.1:${this.viteDevPort}`;
    const proxyHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'origin' ||
        lower === 'referer' ||
        lower === 'cookie'
      ) {
        continue;
      }
      proxyHeaders[k] = v;
    }
    proxyHeaders['host'] = viteHost;

    const viteReq = httpRequest(
      {
        hostname: '127.0.0.1',
        port: this.viteDevPort,
        path: rawUrl,
        method: req.method,
        headers: proxyHeaders,
      },
      (viteRes) => {
        res.statusCode = viteRes.statusCode ?? 200;
        for (const [k, v] of Object.entries(viteRes.headers)) {
          if (v !== undefined && k.toLowerCase() !== 'transfer-encoding') {
            res.setHeader(k, v);
          }
        }
        viteRes.pipe(res);
      },
    );

    viteReq.on('error', () => {
      this.viteProbeCache = { alive: false, expiresAt: Date.now() + 3000 };
      if (this.staticWebDir && existsSync(this.staticWebDir)) {
        void this.serveFromStaticDir(
          res,
          this.staticWebDir,
          pathname,
          req.method === 'HEAD',
        );
        return;
      }
      if (!res.headersSent) {
        res.statusCode = 502;
        res.end('Frontend unavailable');
      }
    });

    viteReq.end();
  }

  private async serveFromStaticDir(
    res: ServerResponse,
    rootDir: string,
    pathname: string,
    headOnly: boolean,
  ): Promise<void> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }
    const relativeReq =
      decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    let targetPath: string;
    try {
      targetPath = await assertPathInsideRoot(
        rootDir,
        join(rootDir, relativeReq),
      );
    } catch {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    let fileToServe = targetPath;
    if (!existsSync(fileToServe) || !statSync(fileToServe).isFile()) {
      // SPA fallback only for extensionless navigation routes
      if (!extname(relativeReq)) {
        fileToServe = join(rootDir, 'index.html');
      }
      if (!existsSync(fileToServe) || !statSync(fileToServe).isFile()) {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
    }

    const ext = extname(fileToServe).toLowerCase();
    res.statusCode = 200;
    res.setHeader(
      'Content-Type',
      MIME_TYPES[ext] ?? 'application/octet-stream',
    );
    res.setHeader(
      'Cache-Control',
      ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    );
    if (headOnly) {
      res.end();
      return;
    }
    createReadStream(fileToServe).pipe(res);
  }

  private handleWsUpgrade(
    wsServer: WebSocketServer,
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
  ): void {
    const rejectUpgrade = (statusLine: string) => {
      try {
        socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
      } catch {
        // ignore write errors
      }
      socket.destroy();
    };

    if (!isPrivateNetworkAddress(req.socket.remoteAddress)) {
      rejectUpgrade('403 Forbidden');
      return;
    }

    const originHeader = Array.isArray(req.headers.origin)
      ? req.headers.origin[0]
      : req.headers.origin;
    if (!originHeader || !sameHostOrigin(originHeader, req.headers.host)) {
      rejectUpgrade('403 Forbidden');
      return;
    }

    const session = this.authenticateCookie(req);
    if (!session) {
      rejectUpgrade('401 Unauthorized');
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      rejectUpgrade('400 Bad Request');
      return;
    }

    if (parsedUrl.pathname === '/ws/office') {
      const token = parsedUrl.searchParams.get('token') ?? '';
      if (!safeEqualText(token, session.csrfToken)) {
        rejectUpgrade('401 Unauthorized');
        return;
      }
      wsServer.handleUpgrade(req, socket, head, (clientWs) => {
        this.bridgeOfficeWs(session, clientWs);
      });
      return;
    }

    if (parsedUrl.pathname === '/ws/terminal') {
      wsServer.handleUpgrade(req, socket, head, (clientWs) => {
        this.bridgeTerminalWs(session, clientWs);
      });
      return;
    }

    rejectUpgrade('404 Not Found');
  }

  private bridgeOfficeWs(session: PairedSession, clientWs: WebSocket): void {
    session.sockets.add(clientWs);
    const localOrigin = `http://127.0.0.1:${this.localBackendPort}`;
    const upstreamUrl = `ws://127.0.0.1:${this.localBackendPort}/ws/office?token=${encodeURIComponent(getServerSessionToken())}`;
    const upstream = new WebSocket(upstreamUrl, { origin: localOrigin });

    upstream.on('message', (data: RawData, isBinary: boolean) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(data, { binary: isBinary });
      }
    });
    upstream.on('close', (code) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close(code >= 1000 && code < 5000 ? code : 1000);
      }
    });
    upstream.on('error', () => {
      try {
        clientWs.close(1011);
      } catch {
        clientWs.terminate();
      }
    });

    clientWs.on('close', () => {
      session.sockets.delete(clientWs);
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.close();
      } else if (upstream.readyState === WebSocket.CONNECTING) {
        upstream.terminate();
      }
    });
    clientWs.on('error', () => {
      clientWs.close();
    });
  }

  private bridgeTerminalWs(session: PairedSession, clientWs: WebSocket): void {
    session.sockets.add(clientWs);
    const localOrigin = `http://127.0.0.1:${this.localBackendPort}`;
    const upstreamUrl = `ws://127.0.0.1:${this.localBackendPort}/ws/terminal`;
    const upstream = new WebSocket(upstreamUrl, { origin: localOrigin });

    let attached = false;
    let upstreamOpen = false;
    const queuedToUpstream: string[] = [];

    const flushToUpstream = () => {
      if (!upstreamOpen || upstream.readyState !== WebSocket.OPEN) return;
      while (queuedToUpstream.length > 0) {
        upstream.send(queuedToUpstream.shift()!);
      }
    };

    upstream.on('open', () => {
      upstreamOpen = true;
      flushToUpstream();
    });

    upstream.on('message', (data: RawData, isBinary: boolean) => {
      if (clientWs.readyState !== WebSocket.OPEN) return;
      if (clientWs.bufferedAmount > 2 * 1024 * 1024) {
        clientWs.terminate();
        return;
      }
      clientWs.send(data, { binary: isBinary });
    });

    upstream.on('close', (code) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close(code === 4009 ? 4009 : code === 1008 ? 1008 : 1000);
      }
    });

    upstream.on('error', () => {
      try {
        clientWs.close(1011);
      } catch {
        clientWs.terminate();
      }
    });

    clientWs.on('message', (data: RawData, isBinary: boolean) => {
      if (clientWs.readyState !== WebSocket.OPEN || isBinary) {
        clientWs.close(1008);
        return;
      }
      session.lastSeenMs = Date.now();
      session.lastSeenAt = new Date(session.lastSeenMs).toISOString();

      if (!attached) {
        let frame: Record<string, unknown> | null;
        try {
          frame = JSON.parse(data.toString()) as Record<string, unknown>;
        } catch {
          frame = null;
        }
        if (
          !frame ||
          frame.type !== 'attach' ||
          typeof frame.token !== 'string'
        ) {
          clientWs.send(
            JSON.stringify({
              type: 'error',
              code: 'invalid',
              message: '终端握手消息格式不正确。',
            }),
          );
          clientWs.close(1008);
          return;
        }
        if (!safeEqualText(frame.token, session.csrfToken)) {
          clientWs.send(
            JSON.stringify({
              type: 'error',
              code: 'auth',
              message: '手机连接凭证已失效，请重新验证配对码。',
            }),
          );
          clientWs.close(1008);
          return;
        }
        attached = true;
        const rewritten = JSON.stringify({
          ...frame,
          token: getTerminalToken(),
        });
        queuedToUpstream.push(rewritten);
        flushToUpstream();
        return;
      }

      if (queuedToUpstream.length > 64) {
        clientWs.close(1008);
        return;
      }
      queuedToUpstream.push(data.toString());
      flushToUpstream();
    });

    clientWs.on('close', () => {
      session.sockets.delete(clientWs);
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.close();
      } else if (upstream.readyState === WebSocket.CONNECTING) {
        upstream.terminate();
      }
    });

    clientWs.on('error', () => {
      clientWs.close();
    });
  }
}
