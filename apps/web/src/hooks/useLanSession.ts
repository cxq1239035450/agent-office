import { useCallback, useEffect, useState } from 'react';
import { api, setClientSessionToken } from '../api/client';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function isLoopbackHostname(hostname: string): boolean {
  return !hostname || LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function consumeHashParams(): {
  pairKey: string | null;
  preferMobile: boolean;
} {
  if (typeof window === 'undefined') {
    return { pairKey: null, preferMobile: false };
  }
  const rawHash = window.location.hash.replace(/^#/, '');
  if (!rawHash) {
    return { pairKey: null, preferMobile: false };
  }
  const params = new URLSearchParams(rawHash);
  const pairKey = params.get('p') ?? params.get('pair');
  const preferMobile =
    params.get('m') === '1' || params.get('mobile') === '1' || Boolean(pairKey);

  if (pairKey) {
    params.delete('p');
    params.delete('pair');
    const nextHash = params.toString();
    const cleanUrl =
      window.location.pathname +
      window.location.search +
      (nextHash ? `#${nextHash}` : '');
    window.history.replaceState(null, '', cleanUrl);
  }
  return { pairKey, preferMobile };
}

function shouldDefaultMobileView(
  preferMobileFromHash: boolean,
  isLan: boolean,
): boolean {
  if (preferMobileFromHash) return true;
  if (typeof window === 'undefined') return false;
  const narrow = window.innerWidth <= 820;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  return (isLan && narrow) || (narrow && coarse);
}

export interface LanClientState {
  isLanClient: boolean;
  checking: boolean;
  authenticated: boolean;
  authError: string;
  deviceLabel?: string;
  mobileView: boolean;
  setMobileView: (next: boolean) => void;
  submitPin: (pin: string) => Promise<boolean>;
  logout: () => Promise<void>;
}

/**
 * Manages LAN mobile pairing lifecycle and mobile controller view activation.
 * Loopback desktop clients bypass network checks synchronously on first render.
 */
export function useLanSession(): LanClientState {
  const [initial] = useState(() => {
    const isLan =
      typeof window !== 'undefined' &&
      !isLoopbackHostname(window.location.hostname);
    const { pairKey, preferMobile } = consumeHashParams();
    return {
      isLan,
      pairKey,
      mobile: shouldDefaultMobileView(preferMobile, isLan),
    };
  });

  const [checking, setChecking] = useState<boolean>(initial.isLan);
  const [authenticated, setAuthenticated] = useState<boolean>(!initial.isLan);
  const [authError, setAuthError] = useState<string>('');
  const [deviceLabel, setDeviceLabel] = useState<string | undefined>();
  const [mobileView, setMobileView] = useState<boolean>(initial.mobile);

  useEffect(() => {
    if (!initial.isLan) return;
    let cancelled = false;

    const bootstrap = async () => {
      setChecking(true);
      try {
        if (initial.pairKey) {
          const paired = await api.pairLanDevice({ pairKey: initial.pairKey });
          if (cancelled) return;
          setClientSessionToken(paired.csrfToken);
          setAuthenticated(true);
          setAuthError('');
          setChecking(false);
          return;
        }
      } catch (err) {
        if (!cancelled) {
          setAuthError(
            err instanceof Error
              ? err.message
              : '二维码配对链接已失效，请输入 6 位配对码。',
          );
        }
      }

      try {
        const session = await api.getLanSession();
        if (cancelled) return;
        if (session.authenticated) {
          if (session.csrfToken) setClientSessionToken(session.csrfToken);
          setDeviceLabel(session.deviceLabel);
          setAuthenticated(true);
        } else {
          setAuthenticated(false);
        }
      } catch {
        if (!cancelled) {
          setAuthenticated(false);
          setAuthError('无法连接主机局域网服务，请确认与电脑处于同一 Wi-Fi。');
        }
      } finally {
        if (!cancelled) setChecking(false);
      }
    };

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [initial.isLan, initial.pairKey]);

  const submitPin = useCallback(async (pin: string): Promise<boolean> => {
    const cleaned = pin.trim();
    if (!/^\d{6}$/.test(cleaned)) {
      setAuthError('请输入完整的 6 位数字配对码。');
      return false;
    }
    setAuthError('');
    try {
      const res = await api.pairLanDevice({ pin: cleaned });
      setClientSessionToken(res.csrfToken);
      setAuthenticated(true);
      return true;
    } catch (err) {
      setAuthError(
        err instanceof Error ? err.message : '配对失败，请检查配对码。',
      );
      return false;
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logoutLanDevice();
    } catch {
      // Proceed to lock UI locally even if network dropped.
    }
    setAuthenticated(false);
    setAuthError('');
  }, []);

  return {
    isLanClient: initial.isLan,
    checking,
    authenticated,
    authError,
    deviceLabel,
    mobileView,
    setMobileView,
    submitPin,
    logout,
  };
}
