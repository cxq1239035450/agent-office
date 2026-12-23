import { useEffect, useMemo, useRef, useState } from "react";
import type { LanAccessStatus, LanAddressKind } from "@agent-office/shared";
import { api } from "../api/client";
import { buildQrSvgPath, encodeQrMatrix } from "../lib/qrcode";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import "../styles/lanMobile.css";

interface Props {
  open: boolean;
  status: LanAccessStatus | null;
  onStatusChange: (next: LanAccessStatus) => void;
  onOpenMobilePreview: () => void;
  onClose: () => void;
}

const KIND_LABELS: Record<LanAddressKind, string> = {
  wifi: "Wi-Fi 无线局域网",
  ethernet: "有线以太网",
  vpn: "虚拟组网 (Tailscale/VPN)",
  virtual: "本机虚拟网卡",
  other: "局域网网卡",
};

const errMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Host-side native `<dialog>` for toggling LAN mobile access, rendering the
 * pairing QR code & 6-digit PIN, selecting network adapters, and revoking phones.
 */
export function LanPairingModal({
  open,
  status,
  onStatusChange,
  onOpenMobilePreview,
  onClose,
}: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<"url" | "pin" | null>(null);
  const [selectedIp, setSelectedIp] = useState<string>("");
  const [customPort, setCustomPort] = useState<string>("3100");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Poll connected device list while the modal stays open
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const sync = async () => {
      try {
        const latest = await api.getLanStatus();
        if (!cancelled) onStatusChange(latest);
      } catch (e) {
        if (!cancelled) setError(errMessage(e));
      }
    };
    void sync();
    const timer = setInterval(() => void sync(), 4000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open, onStatusChange]);

  const addresses = useMemo(() => status?.addresses ?? [], [status?.addresses]);
  const activeCandidate = useMemo(() => {
    if (!addresses.length) return null;
    return addresses.find((a) => a.ip === selectedIp) ?? addresses[0];
  }, [addresses, selectedIp]);

  const pairingUrl = activeCandidate?.pairingUrl;
  const qrSvg = useMemo(() => {
    if (!pairingUrl) return null;
    try {
      const matrix = encodeQrMatrix(pairingUrl);
      return buildQrSvgPath(matrix, 3);
    } catch {
      return null;
    }
  }, [pairingUrl]);

  async function handleEnable() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const parsed = customPort.trim() ? Number(customPort.trim()) : undefined;
      if (
        parsed !== undefined &&
        (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535)
      ) {
        throw new Error("端口号需为 1024–65535 之间的整数。");
      }
      const next = await api.enableLan(parsed);
      onStatusChange(next);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleDisable() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await api.disableLan();
      onStatusChange(next);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleRotate() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await api.rotateLanCredentials();
      onStatusChange(next);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(deviceId: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await api.revokeLanDevice(deviceId);
      onStatusChange(next);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function copyText(value: string, kind: "url" | "pin") {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(kind);
      setTimeout(() => setCopied((c) => (c === kind ? null : c)), 1800);
    } catch {
      setError("复制失败，请手动选中复制。");
    }
  }

  const enabled = Boolean(status?.enabled);

  return (
    <dialog
      ref={dialogRef}
      className="lan-modal"
      aria-labelledby="lan-modal-title"
      onCancel={(e) => {
        if (busy) e.preventDefault();
        else onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="lan-modal-inner">
        <header className="lan-modal-header">
          <div className="lan-modal-title-wrap">
            <span className={`lan-status-dot${enabled ? " is-live" : ""}`} />
            <h2 id="lan-modal-title">手机局域网控制 · 终端与智能体</h2>
          </div>
          <button
            type="button"
            className="btn-icon"
            aria-label="关闭手机连接窗口"
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        {error && (
          <p className="lan-modal-error" role="alert">
            {error}
          </p>
        )}

        {!enabled ? (
          <div className="lan-disabled-body">
            <p className="lan-desc">
              Agent Office 主服务默认仅绑定本机回环（<code>127.0.0.1</code>）。
              开启局域网连接后，系统将启动独立受控网关：手机与电脑连接同一
              Wi-Fi（或 Tailscale
              组网）即可扫码遥控成员任务、处理人工审批并接管实时终端。
            </p>
            <div className="lan-port-row">
              <label htmlFor="lan-port-input">监听端口</label>
              <input
                id="lan-port-input"
                type="number"
                min={1024}
                max={65535}
                className="field-input lan-port-input"
                value={customPort}
                onChange={(e) => setCustomPort(e.target.value)}
              />
              <span className="muted">需通过二维码或 6 位配对码验证</span>
            </div>
            <div className="lan-disabled-actions">
              <Button
                type="button"
                onClick={() => void handleEnable()}
                disabled={busy}
              >
                <Icon name="wifi" size={15} />
                {busy ? "正在开启局域网网关…" : "开启局域网手机连接"}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  onClose();
                  onOpenMobilePreview();
                }}
              >
                <Icon name="smartphone" size={15} />
                本机预览掌上界面
              </Button>
            </div>
          </div>
        ) : (
          <div className="lan-enabled-body">
            <div className="lan-qr-grid">
              <div className="lan-qr-frame">
                {qrSvg ? (
                  <svg
                    viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
                    shapeRendering="crispEdges"
                    role="img"
                    aria-label="手机扫码连接二维码"
                  >
                    <rect
                      width={qrSvg.viewBoxSize}
                      height={qrSvg.viewBoxSize}
                      fill="#ffffff"
                    />
                    <path d={qrSvg.path} fill="#16181d" />
                  </svg>
                ) : (
                  <div className="lan-qr-empty">
                    未检测到可用局域网网卡，请检查 Wi-Fi 或网线连接
                  </div>
                )}
              </div>

              <div className="lan-pair-meta">
                {addresses.length > 0 && (
                  <label className="field-label">
                    局域网网卡地址
                    <select
                      className="field-input"
                      aria-label="选择局域网网卡地址"
                      value={activeCandidate?.ip ?? ""}
                      onChange={(e) => setSelectedIp(e.target.value)}
                    >
                      {addresses.map((addr) => (
                        <option key={addr.ip} value={addr.ip}>
                          {addr.ip}:{status?.port} · {addr.interfaceName}（
                          {KIND_LABELS[addr.kind]}）
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {activeCandidate?.kind === "virtual" && (
                  <p className="lan-virtual-warn" role="status">
                    当前选中的是本机虚拟网卡（{activeCandidate.interfaceName}
                    ），手机可能无法直接访问，请切换至 Wi-Fi 或有线网卡。
                  </p>
                )}

                <div className="lan-pin-box">
                  <div>
                    <span className="lan-pin-caption">
                      6 位配对码（手动输入）
                    </span>
                    <strong className="lan-pin-code">
                      {status?.pin
                        ? `${status.pin.slice(0, 3)} ${status.pin.slice(3)}`
                        : "------"}
                    </strong>
                  </div>
                  {status?.pin && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => void copyText(status.pin!, "pin")}
                    >
                      <Icon
                        name={copied === "pin" ? "check" : "copy"}
                        size={13}
                      />
                      {copied === "pin" ? "已复制" : "复制配对码"}
                    </Button>
                  )}
                </div>

                {activeCandidate && (
                  <div className="lan-url-row">
                    <code title={activeCandidate.baseUrl}>
                      {activeCandidate.baseUrl}
                    </code>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        void copyText(activeCandidate.pairingUrl, "url")
                      }
                    >
                      <Icon
                        name={copied === "url" ? "check" : "copy"}
                        size={13}
                      />
                      {copied === "url" ? "已复制免输链接" : "复制扫码链接"}
                    </Button>
                  </div>
                )}

                <p className="muted">
                  手机相机或浏览器扫码可直接免输配对；若无法连接，请确认 Windows
                  防火墙已允许当前专有网络通信。
                </p>
              </div>
            </div>

            <section className="lan-devices-section" aria-label="已授权设备">
              <div className="lan-devices-head">
                <strong>已配对移动设备（{status?.devices.length ?? 0}）</strong>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={() => void handleRotate()}
                  title="重置二维码与 6 位配对码，并立即断开所有已配对设备"
                >
                  <Icon name="refresh" size={13} />
                  重置配对码并清空设备
                </Button>
              </div>

              {status?.devices.length ? (
                <ul className="lan-device-list">
                  {status.devices.map((dev) => (
                    <li key={dev.id}>
                      <Icon name="smartphone" size={15} />
                      <div className="lan-device-info">
                        <strong>{dev.deviceLabel}</strong>
                        <span>
                          {dev.remoteAddress} · 最近活跃{" "}
                          {new Date(dev.lastSeenAt).toLocaleTimeString(
                            "zh-CN",
                            {
                              hour: "2-digit",
                              minute: "2-digit",
                              second: "2-digit",
                            },
                          )}
                        </span>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={busy}
                        onClick={() => void handleRevoke(dev.id)}
                      >
                        断开
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="lan-device-empty">
                  暂未有手机接入。扫码或输入配对码后将在此处实时显示。
                </p>
              )}
            </section>

            <footer className="lan-modal-footer">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  onClose();
                  onOpenMobilePreview();
                }}
              >
                <Icon name="smartphone" size={14} />
                切换至掌上视图
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={busy}
                onClick={() => void handleDisable()}
              >
                关闭局域网连接
              </Button>
            </footer>
          </div>
        )}
      </div>
    </dialog>
  );
}
