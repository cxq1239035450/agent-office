/**
 * Loopback-only origin policy shared by HTTP CORS and the `/ws/office` WebSocket upgrade.
 *
 * Browsers attach `Origin` to cross-site requests, so any web page could otherwise read
 * local office events through `ws://127.0.0.1`. Requests without an `Origin` header come from
 * non-browser clients (CLI tools, the orchestrator MCP, tests) and are allowed; the server only
 * listens on 127.0.0.1, so they are already local. The Electron renderer and the Vite dev server
 * both load from `http://127.0.0.1:<port>`, which this rule accepts.
 */
const LOOPBACK_ORIGIN_PATTERN =
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export function isAllowedLocalOrigin(
  origin: string | null | undefined,
): boolean {
  return !origin || LOOPBACK_ORIGIN_PATTERN.test(origin);
}
