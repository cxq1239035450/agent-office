import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import type { LanAddressCandidate, LanAddressKind } from '@agent-office/shared';

const VIRTUAL_IFACE_RE =
  /vEthernet|WSL|Hyper-V|VirtualBox|vboxnet|VMware|VMnet|Docker|br-|veth|Loopback|Npcap|TAP-Windows/i;
const VPN_IFACE_RE = /Tailscale|ZeroTier|WireGuard|utun|tun\d/i;
const WIFI_IFACE_RE = /Wi-?Fi|WLAN|Wireless|无线|AirPort|^en0$/i;
const ETHERNET_IFACE_RE = /Ethernet|以太网|^eth\d|^en\d|^eno\d|^enp\d/i;

const KIND_PRIORITY: Record<LanAddressKind, number> = {
  wifi: 0,
  ethernet: 1,
  other: 2,
  vpn: 3,
  virtual: 4,
};

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (p !== '' && /^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
}

/**
 * Checks whether an IPv4 address belongs to loopback, RFC 1918 private LAN,
 * link-local, or CGNAT/Mesh VPN (`100.64.0.0/10`, used by Tailscale/ZeroTier).
 */
export function isPrivateOrMeshIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Guard enforced on every incoming socket connection to the `0.0.0.0` LAN gateway.
 * Rejects public WAN source addresses even if the host firewall or router is misconfigured.
 */
export function isPrivateNetworkAddress(
  remoteAddress: string | undefined,
): boolean {
  if (!remoteAddress) return false;
  const normalized = remoteAddress.trim().toLowerCase();
  if (normalized === '::1') return true;
  if (normalized.startsWith('::ffff:')) {
    return isPrivateOrMeshIpv4(normalized.slice('::ffff:'.length));
  }
  if (normalized.includes('.')) {
    return isPrivateOrMeshIpv4(normalized);
  }
  // IPv6 Unique Local (fc00::/7) and Link-Local (fe80::/10)
  if (/^f[cd][0-9a-f]{0,2}:/.test(normalized)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true;
  return false;
}

export function classifyLanInterface(
  interfaceName: string,
  ip: string,
): LanAddressKind {
  // Default VirtualBox Host-Only adapter address on Windows/macOS/Linux
  if (VIRTUAL_IFACE_RE.test(interfaceName) || ip === '192.168.56.1') {
    return 'virtual';
  }
  const octets = parseIpv4Octets(ip);
  if (
    VPN_IFACE_RE.test(interfaceName) ||
    (octets && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127)
  ) {
    return 'vpn';
  }
  if (WIFI_IFACE_RE.test(interfaceName)) return 'wifi';
  if (ETHERNET_IFACE_RE.test(interfaceName)) return 'ethernet';
  return 'other';
}

/**
 * Enumerates reachable local IPv4 addresses sorted so physical Wi-Fi and Ethernet
 * interfaces appear ahead of mesh VPNs and Hyper-V / WSL / VMware virtual switches.
 */
export function discoverLanAddresses(
  port: number,
  pairKey: string,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): LanAddressCandidate[] {
  const candidates: LanAddressCandidate[] = [];
  const seenIps = new Set<string>();

  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      const isIpv4 =
        info.family === 'IPv4' || (info as { family: unknown }).family === 4;
      if (!isIpv4 || info.internal) continue;
      if (!isPrivateOrMeshIpv4(info.address) || seenIps.has(info.address)) {
        continue;
      }
      seenIps.add(info.address);
      const kind = classifyLanInterface(ifaceName, info.address);
      const baseUrl = `http://${info.address}:${port}`;
      candidates.push({
        ip: info.address,
        interfaceName: ifaceName,
        kind,
        baseUrl,
        pairingUrl: `${baseUrl}/#m=1&p=${pairKey}`,
      });
    }
  }

  candidates.sort((a, b) => {
    const prio = KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind];
    if (prio !== 0) return prio;
    // Prefer 192.168.x.x / 10.x.x.x over 172.16-31.x.x when interface names are generic
    const a192 = a.ip.startsWith('192.168.')
      ? 0
      : a.ip.startsWith('10.')
        ? 1
        : 2;
    const b192 = b.ip.startsWith('192.168.')
      ? 0
      : b.ip.startsWith('10.')
        ? 1
        : 2;
    return a192 - b192 || a.ip.localeCompare(b.ip);
  });

  return candidates;
}
