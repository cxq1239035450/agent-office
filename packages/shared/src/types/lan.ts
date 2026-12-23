/** Classification of a local IPv4 network interface candidate for LAN access. */
export type LanAddressKind = 'wifi' | 'ethernet' | 'vpn' | 'virtual' | 'other';

/** Reachable local network address discovered on the host machine. */
export interface LanAddressCandidate {
  /** IPv4 address string (e.g. `192.168.1.23`). */
  ip: string;
  /** OS network adapter name (e.g. `WLAN`, `en0`, `Tailscale`). */
  interfaceName: string;
  /** Adapter category used to prioritize physical Wi-Fi/Ethernet over virtual bridges. */
  kind: LanAddressKind;
  /** Base HTTP URL on this interface (`http://<ip>:<port>`). */
  baseUrl: string;
  /** Full mobile QR pairing URL (`http://<ip>:<port>/#m=1&p=<pairKey>`). */
  pairingUrl: string;
}

/** Active mobile or remote LAN browser session paired with the host. */
export interface LanPairedDevice {
  /** Unique server-assigned device session identifier. */
  id: string;
  /** Human-readable client summary derived from User-Agent or pairing label. */
  deviceLabel: string;
  /** Client IPv4/IPv6 address observed on the LAN socket. */
  remoteAddress: string;
  /** ISO-8601 UTC timestamp when the device paired. */
  pairedAt: string;
  /** ISO-8601 UTC timestamp of the device's latest authenticated request or WS frame. */
  lastSeenAt: string;
}

/**
 * Host-only LAN gateway status returned by `GET /api/lan/status` on loopback (`127.0.0.1`).
 * Never exposed to remote LAN clients so pairing secrets stay on the host screen.
 */
export interface LanAccessStatus {
  /** Whether the `0.0.0.0` LAN gateway listener is currently accepting connections. */
  enabled: boolean;
  /** Bound TCP port of the LAN listener when `enabled === true` (default preference `3100`). */
  port: number | null;
  /** 6-digit numeric pairing code for manual mobile entry when `enabled === true`. */
  pin: string | null;
  /** Discovered LAN IPv4 addresses sorted with physical Wi-Fi/Ethernet first. */
  addresses: LanAddressCandidate[];
  /** Currently authorized mobile/LAN device sessions. */
  devices: LanPairedDevice[];
}

/** Optional parameters when enabling the LAN gateway from the local workbench. */
export interface LanEnableRequest {
  /** Preferred TCP port (`1024..65535`); falls back to an available port when omitted. */
  port?: number;
}

/** Authentication check returned to a remote LAN browser via `GET /api/lan/session`. */
export interface LanSessionStatus {
  /** Always `true` when answered by the LAN gateway listener. */
  lanMode: true;
  /** Whether the caller's `ao_lan_session` cookie corresponds to an active paired session. */
  authenticated: boolean;
  /** Per-device token required in `X-Agent-Office-Token` and WS upgrades when authenticated. */
  csrfToken?: string;
  /** Display name recorded for this paired device. */
  deviceLabel?: string;
}

/** Payload sent by a mobile browser to `POST /api/lan/pair` via QR key or 6-digit PIN. */
export interface LanPairRequest {
  /** Cryptographic pairing key scanned from the desktop QR code (`#m=1&p=<pairKey>`). */
  pairKey?: string;
  /** 6-digit numeric PIN typed manually on the mobile keypad. */
  pin?: string;
  /** Optional readable device label (e.g. `iPhone · Safari`). */
  deviceLabel?: string;
}

/** Successful pairing response from `POST /api/lan/pair` (accompanies `HttpOnly` cookie). */
export interface LanPairResponse {
  ok: true;
  /** Per-device token used by the paired client for mutating API calls and WS handshakes. */
  csrfToken: string;
  /** Assigned device session identifier. */
  deviceId: string;
}
