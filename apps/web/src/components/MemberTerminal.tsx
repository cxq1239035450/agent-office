import { useLayoutEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import {
  CircleStop,
  Power,
  RefreshCw,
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

interface Props {
  roomId: string;
  agent: AgentProfile;
  initialKind?: TerminalKind;
}

export default function MemberTerminal({ roomId, agent, initialKind }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const client = useRef<ReturnType<typeof connectMemberTerminal> | null>(null);
  const [status, setStatus] = useState<TerminalStatus>({
    phase: "connecting",
    kind: initialKind,
  });
  const { phase, kind, message, code } = status;

  useLayoutEffect(() => {
    const container = host.current;
    if (!container) return;
    const term = new Terminal({
      cursorBlink: true,
      disableStdin: true,
      scrollback: 3000,
      fontFamily: "'Cascadia Mono', Consolas, 'JetBrains Mono', monospace",
      fontSize: 13,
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
    fit();
    term.attachCustomKeyEventHandler(
      (e) => !(e.ctrlKey && e.key.toLowerCase() === "c" && term.hasSelection()),
    );
    term.focus();
    // Radix activates a tab on pointer-down. The browser may then focus the
    // trigger after this layout effect, particularly once the chunk is cached.
    const focusFrame = requestAnimationFrame(() => {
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
    const observer = new ResizeObserver(() => connection.fit());
    observer.observe(container);
    return () => {
      cancelAnimationFrame(focusFrame);
      observer.disconnect();
      client.current = null;
      connection.dispose();
      term.dispose();
    };
  }, [roomId, agent.id, initialKind]);

  const cliName = ENGINE_LABELS[agent.provider];
  const canOpen = phase === "exited" || code === "missing" || code === "launch";
  const reconnect = (phase === "error" && !canOpen) || phase === "reconnecting";
  return (
    <section
      className="member-terminal"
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
                中断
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
                关闭终端
              </Button>
            </>
          )}
          {reconnect && (
            <Button
              variant="ghost"
              size="xs"
              type="button"
              onClick={() => client.current?.restart()}
            >
              <RefreshCw aria-hidden="true" />
              重新连接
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
          {canOpen && (
            <div className="flex flex-wrap items-center gap-2">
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
            </div>
          )}
        </div>
      )}
      <div className="term-surface">
        <div className="term-host" ref={host} />
      </div>
    </section>
  );
}
