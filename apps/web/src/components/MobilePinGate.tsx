import { useRef, useState, type FormEvent } from "react";
import { Delete, ShieldCheck, Wifi } from "lucide-react";
import "../styles/lanMobile.css";

interface Props {
  checking: boolean;
  error: string;
  onSubmitPin: (pin: string) => Promise<boolean>;
}

const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

/**
 * Authentication gate shown on mobile/LAN browsers before granting access to
 * workspaces, agent tasks, or PTY terminals.
 */
export function MobilePinGate({ checking, error, onSubmitPin }: Props) {
  const [pin, setPin] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const hostText =
    typeof window !== "undefined" ? window.location.host : "局域网主机";

  async function verify(code: string) {
    if (submitting || code.length !== 6) return;
    setSubmitting(true);
    try {
      const ok = await onSubmitPin(code);
      if (!ok) setPin("");
    } finally {
      setSubmitting(false);
    }
  }

  function pushDigit(d: string) {
    if (submitting || pin.length >= 6) return;
    const next = `${pin}${d}`.slice(0, 6);
    setPin(next);
    if (next.length === 6) {
      void verify(next);
    }
  }

  function backspace() {
    if (submitting || !pin.length) return;
    setPin((prev) => prev.slice(0, -1));
  }

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    void verify(pin);
  }

  if (checking) {
    return (
      <main className="lan-pin-shell" aria-busy="true">
        <div className="lan-pin-card">
          <p className="lan-pin-checking" role="status">
            正在建立局域网加密会话…
          </p>
        </div>
      </main>
    );
  }

  return (
    <main className="lan-pin-shell">
      <section className="lan-pin-card" aria-labelledby="lan-gate-title">
        <header className="lan-pin-head">
          <div className="lan-pin-brand">
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <path d="M12 1 22 6.5 12 12 2 6.5Z" fill="#a6d2ff" />
              <path d="M2 8.5 11 13.5V23L2 18Z" fill="#538ef1" />
              <path d="M22 8.5 13 13.5V23L22 18Z" fill="#78afff" />
              <path d="M12 5.5 16 7.7 12 10 8 7.7Z" fill="#23355b" />
            </svg>
            <strong>Agent Office</strong>
          </div>
          <span className="lan-host-badge">
            <Wifi size={12} aria-hidden="true" />
            {hostText}
          </span>
        </header>

        <h1 id="lan-gate-title">手机局域网遥控授权</h1>
        <p className="lan-pin-sub">
          请在电脑端点击顶栏「手机连接」，扫描二维码或输入下方 6 位配对码。
        </p>

        <form onSubmit={handleFormSubmit} className="lan-pin-form">
          <div
            className="lan-pin-slots"
            onClick={() => inputRef.current?.focus()}
            role="group"
            aria-label="6 位数字配对码"
          >
            {Array.from({ length: 6 }, (_, idx) => {
              const ch = pin[idx] ?? "";
              const active = idx === pin.length && pin.length < 6;
              return (
                <span
                  key={idx}
                  className={`lan-pin-slot${ch ? " is-filled" : ""}${active ? " is-active" : ""}`}
                >
                  {ch || "·"}
                </span>
              );
            })}
          </div>
          <input
            ref={inputRef}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="one-time-code"
            maxLength={6}
            aria-label="输入 6 位数字配对码"
            className="lan-pin-sr-input"
            value={pin}
            disabled={submitting}
            onChange={(e) => {
              const cleaned = e.target.value.replace(/\D+/g, "").slice(0, 6);
              setPin(cleaned);
              if (cleaned.length === 6) void verify(cleaned);
            }}
          />

          {error && (
            <p className="lan-pin-error" role="alert">
              {error}
            </p>
          )}

          <div className="lan-keypad" role="group" aria-label="数字键盘">
            {DIGITS.map((d) => (
              <button
                key={d}
                type="button"
                className="lan-key"
                disabled={submitting}
                onClick={() => pushDigit(d)}
              >
                {d}
              </button>
            ))}
            <button
              type="button"
              className="lan-key is-aux"
              disabled={submitting || pin.length === 0}
              onClick={() => setPin("")}
            >
              清空
            </button>
            <button
              type="button"
              className="lan-key"
              disabled={submitting}
              onClick={() => pushDigit("0")}
            >
              0
            </button>
            <button
              type="button"
              className="lan-key is-aux"
              aria-label="退格"
              disabled={submitting || pin.length === 0}
              onClick={backspace}
            >
              <Delete size={17} aria-hidden="true" />
            </button>
          </div>

          <button
            type="submit"
            className="lan-submit-btn"
            disabled={submitting || pin.length !== 6}
          >
            <ShieldCheck size={16} aria-hidden="true" />
            {submitting ? "正在验证配对…" : "连接工作台与终端"}
          </button>
        </form>
      </section>
    </main>
  );
}
