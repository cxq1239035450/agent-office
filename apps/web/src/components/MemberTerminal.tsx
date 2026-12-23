import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import {
  CircleStop,
  Keyboard,
  MessageSquarePlus,
  Minus,
  Plus,
  Power,
  RefreshCw,
  SendHorizontal,
  SquareTerminal,
  Terminal as Shell,
} from "lucide-react";
import type { AgentProfile, TerminalKind } from "@agent-office/shared";
import {
  connectMemberTerminal,
  type TerminalStatus,
} from "../api/memberTerminal";
import { ENGINE_LABELS } from "../engines";
import { Button } from "./ui/button";
import "@xterm/xterm/css/xterm.css";
import "../styles/memberTerminal.css";

const phases = {
  connecting: "连接中",
  live: "在线",
  reconnecting: "断线重连中",
  closing: "关闭中",
  exited: "已退出",
  error: "未连接",
};

const FONT_STORAGE_KEY = "ao_term_font_size";
const MIN_FONT_SIZE = 11;
const MAX_FONT_SIZE = 18;

function detectCoarsePointer(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia?.("(pointer: coarse)").matches || window.innerWidth <= 820
  );
}

function loadInitialFontSize(mobileMode?: boolean): number {
  if (typeof window !== "undefined") {
    try {
      const saved = Number(window.localStorage.getItem(FONT_STORAGE_KEY));
      if (
        Number.isInteger(saved) &&
        saved >= MIN_FONT_SIZE &&
        saved <= MAX_FONT_SIZE
      ) {
        return saved;
      }
    } catch {
      // Ignore storage access errors in restricted webviews.
    }
  }
  return mobileMode || detectCoarsePointer() ? 12 : 13;
}

interface QuickKey {
  id: string;
  label: string;
  title: string;
  seq: string;
  accent?: boolean;
}

const TOUCH_KEYS: readonly QuickKey[] = [
  { id: "esc", label: "ESC", title: "发送 Escape", seq: "\x1b" },
  { id: "tab", label: "TAB", title: "发送 Tab 补全", seq: "\t" },
  {
    id: "stab",
    label: "⇧TAB",
    title: "发送 Shift+Tab（切换 Agent 模式）",
    seq: "\x1b[Z",
  },
  { id: "up", label: "↑", title: "上一条历史 / 上移", seq: "\x1b[A" },
  { id: "down", label: "↓", title: "下一条历史 / 下移", seq: "\x1b[B" },
  { id: "left", label: "←", title: "光标左移", seq: "\x1b[D" },
  { id: "right", label: "→", title: "光标右移", seq: "\x1b[C" },
  { id: "slash", label: "/", title: "输入斜杠命令 /", seq: "/" },
  { id: "dash", label: "-", title: "输入参数连字符 -", seq: "-" },
  { id: "ctrlc", label: "^C", title: "发送 Ctrl+C 中断", seq: "\x03" },
  { id: "ctrld", label: "^D", title: "发送 Ctrl+D (EOF)", seq: "\x04" },
  { id: "ctrll", label: "^L", title: "发送 Ctrl+L 清屏", seq: "\x0c" },
  {
    id: "enter",
    label: "⏎",
    title: "发送回车执行",
    seq: "\r",
    accent: true,
  },
];

function toCtrlSequence(raw: string): string {
  if (raw.length === 1) {
    const upper = raw.toUpperCase().charCodeAt(0);
    if (upper >= 64 && upper <= 95) {
      return String.fromCharCode(upper - 64);
    }
  }
  return raw;
}

interface Props {
  roomId: string;
  agent: AgentProfile;
  initialKind?: TerminalKind;
  /** Enables mobile-first defaults (persistent touch keybar & IME line buffer). */
  mobileMode?: boolean;
}

export default function MemberTerminal({
  roomId,
  agent,
  initialKind,
  mobileMode = false,
}: Props) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const client = useRef<ReturnType<typeof connectMemberTerminal> | null>(null);
  const ctrlArmedRef = useRef(false);

  const [status, setStatus] = useState<TerminalStatus>({
    phase: "connecting",
    kind: initialKind,
  });
  const [fontSize, setFontSize] = useState(() =>
    loadInitialFontSize(mobileMode),
  );
  const [showKeybar, setShowKeybar] = useState(
    () => mobileMode || detectCoarsePointer(),
  );
  const [showLineInput, setShowLineInput] = useState(() => mobileMode);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [lineBuffer, setLineBuffer] = useState("");

  const { phase, kind, message, code } = status;

  const setCtrlState = (next: boolean) => {
    ctrlArmedRef.current = next;
    setCtrlArmed(next);
  };

  useLayoutEffect(() => {
    const container = host.current;
    if (!container) return;
    const term = new Terminal({
      cursorBlink: true,
      disableStdin: true,
      scrollback: 3000,
      fontFamily: "'Cascadia Mono', Consolas, 'JetBrains Mono', monospace",
      fontSize: loadInitialFontSize(mobileMode),
      lineHeight: 1.2,
      theme: {
        background: "#181a1f",
        foreground: "#e4e7ee",
        cursor: "#dae3ef",
        selectionBackground: "#435276",
      },
      // CLI output must not navigate the app or write to the system clipboard.
      linkHandler: { activate: () => {} },
    });
    termRef.current = term;
    term.parser.registerOscHandler(52, () => true);
    const addon = new FitAddon();
    term.loadAddon(addon);
    term.open(container);
    const fit = () => {
      if (!container.clientWidth || !container.clientHeight) return;
      const size = addon.proposeDimensions();
      if (size && Number.isFinite(size.cols) && Number.isFinite(size.rows))
        term.resize(Math.min(500, size.cols), Math.min(200, size.rows));
    };
    fitRef.current = fit;
    fit();
    term.attachCustomKeyEventHandler(
      (e) => !(e.ctrlKey && e.key.toLowerCase() === "c" && term.hasSelection()),
    );
    if (!mobileMode && !detectCoarsePointer()) {
      term.focus();
    }
    // Radix activates a tab on pointer-down. The browser may then focus the
    // trigger after this layout effect, particularly once the chunk is cached.
    const focusFrame = requestAnimationFrame(() => {
      if (mobileMode || detectCoarsePointer()) return;
      const trigger = container
        .closest(".member-bench")
        ?.querySelector(".bench-modes [role=tab][data-state=active]");
      if (document.activeElement === trigger) term.focus();
    });
    const connection = connectMemberTerminal(
      term,
      roomId,
      agent.id,
      initialKind,
      fit,
      setStatus,
    );
    client.current = connection;

    // Intercept single-character typing when sticky mobile Ctrl modifier is armed
    const stickyCtrlSub = term.onKey(({ key }) => {
      if (ctrlArmedRef.current && key.length === 1) {
        // Consume sticky state visually; xterm's onData receives raw key unless handled via keybar.
        setCtrlState(false);
      }
    });

    const observer = new ResizeObserver(() => connection.fit());
    observer.observe(container);
    return () => {
      cancelAnimationFrame(focusFrame);
      stickyCtrlSub.dispose();
      observer.disconnect();
      client.current = null;
      termRef.current = null;
      fitRef.current = null;
      connection.dispose();
      term.dispose();
    };
  }, [roomId, agent.id, initialKind, mobileMode]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (term.options.fontSize !== fontSize) {
      term.options.fontSize = fontSize;
      fitRef.current?.();
      client.current?.fit();
    }
    try {
      window.localStorage.setItem(FONT_STORAGE_KEY, String(fontSize));
    } catch {
      // Ignore storage quota / privacy mode errors.
    }
  }, [fontSize]);

  const cliName = ENGINE_LABELS[agent.provider];
  const canOpen = phase === "exited" || code === "missing" || code === "launch";
  const reconnect =
    (phase === "error" && !canOpen) ||
    code === "replaced" ||
    phase === "reconnecting";

  function sendKeySequence(seq: string) {
    if (phase !== "live") return;
    const payload = ctrlArmedRef.current ? toCtrlSequence(seq) : seq;
    if (ctrlArmedRef.current) setCtrlState(false);
    client.current?.sendInput(payload);
  }

  function handleSendLineBuffer(e: FormEvent) {
    e.preventDefault();
    if (phase !== "live") return;
    if (!lineBuffer) {
      client.current?.sendInput("\r");
      return;
    }
    const payload = ctrlArmedRef.current
      ? toCtrlSequence(lineBuffer)
      : `${lineBuffer}\r`;
    if (ctrlArmedRef.current) setCtrlState(false);
    client.current?.sendInput(payload);
    setLineBuffer("");
  }

  return (
    <section
      className={`member-terminal${mobileMode ? " is-mobile-terminal" : ""}`}
      aria-label={`${agent.name} 的常驻终端`}
    >
      <div className="term-toolbar">
        <span className="term-state" data-phase={phase} role="status">
          <i aria-hidden="true" />
          {phases[phase]}
        </span>
        <span className="truncate">
          {kind === "shell"
            ? "系统 Shell"
            : kind === "agent"
              ? [ENGINE_LABELS[status.provider ?? agent.provider], status.model]
                  .filter(Boolean)
                  .join(" · ")
              : "成员终端"}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <div className="term-zoom-group" role="group" aria-label="终端字号">
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              disabled={fontSize <= MIN_FONT_SIZE}
              aria-label="减小终端字号"
              title={`减小字号 (${fontSize}px)`}
              onClick={() => setFontSize((s) => Math.max(MIN_FONT_SIZE, s - 1))}
            >
              <Minus aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              disabled={fontSize >= MAX_FONT_SIZE}
              aria-label="增大终端字号"
              title={`增大字号 (${fontSize}px)`}
              onClick={() => setFontSize((s) => Math.min(MAX_FONT_SIZE, s + 1))}
            >
              <Plus aria-hidden="true" />
            </Button>
          </div>
          <Button
            variant="ghost"
            size="xs"
            type="button"
            aria-pressed={showKeybar}
            aria-label={showKeybar ? "收起快捷按键栏" : "展开快捷按键栏"}
            title="切换触控快捷按键栏（Esc / Tab / 方向键 / Ctrl）"
            onClick={() => setShowKeybar((v) => !v)}
          >
            <Keyboard aria-hidden="true" />
            <span className="term-btn-label">按键</span>
          </Button>
          {phase === "live" && (
            <>
              <Button
                variant="ghost"
                size="xs"
                type="button"
                onClick={() => client.current?.interrupt()}
                title="发送 Ctrl+C"
                aria-label="中断终端命令"
              >
                <CircleStop aria-hidden="true" />
                <span className="term-btn-label">中断</span>
              </Button>
              <Button
                variant="ghost"
                size="xs"
                type="button"
                aria-label="关闭终端"
                onClick={() => {
                  if (
                    window.confirm(
                      `关闭 ${agent.name} 的常驻终端？终端内正在运行的程序会停止，自动派单不受影响。`,
                    )
                  )
                    client.current?.stop();
                }}
              >
                <Power aria-hidden="true" />
                <span className="term-btn-label">关闭</span>
              </Button>
            </>
          )}
          {reconnect && (
            <Button
              variant="ghost"
              size="xs"
              type="button"
              onClick={() => client.current?.restart(kind ?? "agent")}
            >
              <RefreshCw aria-hidden="true" />
              {code === "replaced" ? "接管终端" : "重新连接"}
            </Button>
          )}
        </div>
      </div>
      {message && (
        <div
          className="term-message"
          role={phase === "error" ? "alert" : "status"}
        >
          <span>{message}</span>
          <div className="flex flex-wrap items-center gap-2">
            {code === "replaced" && (
              <Button
                variant="outline"
                size="sm"
                type="button"
                onClick={() => client.current?.restart(kind ?? "agent")}
              >
                <RefreshCw aria-hidden="true" />
                在此设备接管
              </Button>
            )}
            {canOpen && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => client.current?.restart("agent")}
                >
                  <SquareTerminal aria-hidden="true" />
                  启动 {cliName}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => client.current?.restart("shell")}
                >
                  <Shell aria-hidden="true" />
                  打开系统 Shell
                </Button>
              </>
            )}
          </div>
        </div>
      )}
      <div className="term-surface">
        <div className="term-host" ref={host} />
      </div>
      {showKeybar && (
        <div className="term-keybar-dock" aria-label="终端触控辅助栏">
          <div
            className="term-keybar-row"
            role="toolbar"
            aria-label="终端特殊按键"
          >
            <button
              type="button"
              className="term-keycap is-modifier"
              aria-pressed={ctrlArmed}
              disabled={phase !== "live"}
              title="锁定下一次按键附带 Ctrl 修饰"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => setCtrlState(!ctrlArmed)}
            >
              <i aria-hidden="true" />
              CTRL
            </button>
            {TOUCH_KEYS.map((k) => (
              <button
                key={k.id}
                type="button"
                className={`term-keycap${k.accent ? " is-enter" : ""}`}
                disabled={phase !== "live"}
                title={k.title}
                aria-label={k.title}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => sendKeySequence(k.seq)}
              >
                {k.label}
              </button>
            ))}
            <button
              type="button"
              className="term-keycap"
              aria-pressed={showLineInput}
              title="打开中文与语音缓冲输入框"
              aria-label="切换中文与语音缓冲输入框"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => setShowLineInput((v) => !v)}
            >
              <MessageSquarePlus size={13} aria-hidden="true" />
              输入行
            </button>
          </div>
          {showLineInput && (
            <form className="term-line-form" onSubmit={handleSendLineBuffer}>
              <input
                type="text"
                className="term-line-input"
                aria-label="向终端发送命令或中文指令"
                placeholder={
                  ctrlArmed
                    ? "已锁定 CTRL：输入单个字母发送组合键…"
                    : "支持中文输入法与手机语音听写，回车发送至终端…"
                }
                disabled={phase !== "live"}
                value={lineBuffer}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => {
                  const val = e.target.value;
                  if (ctrlArmedRef.current && val.length === 1) {
                    client.current?.sendInput(toCtrlSequence(val));
                    setCtrlState(false);
                    setLineBuffer("");
                    return;
                  }
                  setLineBuffer(val);
                }}
              />
              <button
                type="submit"
                className="term-line-send"
                disabled={phase !== "live"}
                aria-label="发送至终端"
                title="发送并回车"
              >
                <SendHorizontal size={14} aria-hidden="true" />
                发送
              </button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
