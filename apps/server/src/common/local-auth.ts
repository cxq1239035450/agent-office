import { randomBytes } from 'node:crypto';

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const desktopTerminalToken = randomBytes(32).toString('hex');

/** Embedded PTYs need a private IPC credential, never a token copied into MCP config. */
export function getTerminalToken(): string {
  return process.env.AGENT_OFFICE_ELECTRON_HOST === '1'
    ? desktopTerminalToken
    : getServerSessionToken();
}
const LOOPBACK_ORIGIN_RE =
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

/**
 * Returns the per-process cryptographic session token used to authenticate
 * mutating HTTP calls, built-in MCP tool requests, and WebSocket upgrades.
 */
export function getServerSessionToken(): string {
  const existing = process.env.AGENT_OFFICE_SESSION_TOKEN?.trim();
  if (existing) return existing;
  const generated = randomBytes(24).toString('hex');
  process.env.AGENT_OFFICE_SESSION_TOKEN = generated;
  return generated;
}

export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  return LOOPBACK_HOST_RE.test(hostHeader.trim());
}

export function isLoopbackOrigin(originOrReferer: string | undefined): boolean {
  if (!originOrReferer) return true;
  try {
    const parsed = new URL(originOrReferer);
    return LOOPBACK_ORIGIN_RE.test(parsed.origin);
  } catch {
    return false;
  }
}
