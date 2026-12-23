import type {
  CliProvider,
  TerminalClientMessage,
  TerminalErrorCode,
  TerminalKind,
  TerminalServerMessage,
} from '@agent-office/shared';
import type { Terminal } from '@xterm/xterm';
import { ensureSessionToken, forgetSessionToken } from './client';

export interface TerminalStatus {
  phase:
    'connecting' | 'live' | 'reconnecting' | 'closing' | 'exited' | 'error';
  kind?: TerminalKind;
  provider?: CliProvider;
  model?: string;
  message?: string;
  code?: TerminalErrorCode;
}

/**
 * One binding for the mounted member. Open is a one-shot user gesture. Lost
 * transports retry with resume only. No input is buffered across attachments.
 */
export function connectMemberTerminal(
  term: Terminal,
  roomId: string,
  agentId: string,
  initialKind: TerminalKind | undefined,
  fit: () => void,
  update: (status: TerminalStatus) => void,
) {
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let retries = 0;
  let online = false;
  let closing = false;
  let replaying = false;
  let sessionId: string | undefined;
  let kind = initialKind;

  function detach() {
    generation++;
    clearTimeout(timer);
    online = replaying = closing = false;
    term.options.disableStdin = true;
    const previous = socket;
    socket = undefined;
    previous?.close();
  }

  function fail(message: string, code?: TerminalErrorCode) {
    detach();
    update({ phase: 'error', kind, message, code });
  }

  function retry() {
    detach();
    const delay = Math.min(1000 * 2 ** retries++, 15000);
    update({ phase: 'reconnecting', kind });
    timer = setTimeout(() => void attach(), delay);
  }

  function send(frame: TerminalClientMessage) {
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(frame));
  }

  function input(data: string) {
    if (!online || !data || !socket) return;
    if (socket.bufferedAmount > 1024 * 1024 || data.length > 1024 * 1024) {
      update({
        phase: 'live',
        kind,
        message: '输入内容过多，本次未发送。请分段输入。',
      });
      return;
    }
    // A paste can span several frames. Keep each Unicode surrogate pair intact.
    for (let i = 0; i < data.length;) {
      let end = Math.min(data.length, i + 16384);
      const last = data.charCodeAt(end - 1);
      if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
      send({ type: 'input', data: data.slice(i, end) });
      i = end;
    }
  }

  const typing = term.onData(input);
  const resize = term.onResize(({ cols, rows }) => {
    if (online) send({ type: 'resize', cols, rows });
  });

  async function attach(open?: TerminalKind, manual = false) {
    const current = generation;
    let token: string;
    try {
      token =
        (await window.agentOfficeDesktop?.getTerminalToken?.()) ??
        (await ensureSessionToken());
    } catch {
      if (generation === current)
        fail('无法获取终端连接凭证，请重新连接。', 'auth');
      return;
    }
    if (generation !== current) return;
    if (!token) return retry();
    const url = new URL('/ws/terminal', location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      return fail('无法建立终端连接。');
    }
    socket = ws;
    timer = setTimeout(retry, 20000);
    ws.onopen = () => {
      if (socket !== ws) return;
      send({
        type: 'attach',
        roomId,
        agentId,
        token,
        mode: open || (manual && sessionId) ? 'open' : 'resume',
        kind: kind ?? 'agent',
        sessionId,
        cols: term.cols,
        rows: term.rows,
      });
    };
    let ready = false;
    let queuedChars = 0;
    ws.onmessage = ({ data }) => {
      if (ws !== socket) return;
      let frame: TerminalServerMessage;
      try {
        frame = JSON.parse(data);
      } catch {
        return fail('无法识别终端消息。');
      }
      if (frame?.type === 'error' && typeof frame.message === 'string') {
        if (frame.code === 'auth') forgetSessionToken(token);
        return fail(frame.message, frame.code);
      }
      if (frame?.type === 'exit' && Number.isInteger(frame.exitCode)) {
        detach();
        update({
          phase: 'exited',
          kind,
          message: `终端已退出，退出码 ${frame.exitCode}`,
        });
        return;
      }
      if (frame?.type === 'ready' && !ready) {
        if (
          typeof frame.sessionId !== 'string' ||
          !frame.sessionId ||
          (sessionId && frame.sessionId !== sessionId) ||
          (frame.kind !== 'agent' && frame.kind !== 'shell') ||
          typeof frame.screen !== 'string' ||
          !Number.isInteger(frame.cols) ||
          frame.cols < 2 ||
          frame.cols > 500 ||
          !Number.isInteger(frame.rows) ||
          frame.rows < 1 ||
          frame.rows > 200
        )
          return fail('无法恢复此终端，请检查会话与窗口尺寸。');
        ready = true;
        clearTimeout(timer);
        sessionId = frame.sessionId;
        kind = frame.kind;
        replaying = true;
        term.reset();
        term.resize(frame.cols, frame.rows);
        // xterm emits answers to terminal queries via onData. Never echo a
        // serialized screen back into the running CLI, even on a slow renderer.
        const enableInput = () => {
          if (ws !== socket) return;
          replaying = false;
          retries = 0;
          online = true;
          fit();
          term.options.disableStdin = false;
          update({
            phase: 'live',
            kind,
            provider: frame.provider,
            model: frame.model,
          });
        };
        if (frame.screen) term.write(frame.screen, enableInput);
        else enableInput();
        return;
      }
      if (frame?.type === 'data' && ready && typeof frame.data === 'string') {
        queuedChars += frame.data.length;
        // Drop a blocked transport and resume from the server snapshot instead of
        // feeding unbounded output to the browser's asynchronous write queue.
        if (queuedChars > 4 * 1024 * 1024) return retry();
        const size = frame.data.length;
        term.write(frame.data, () => {
          queuedChars -= size;
        });
        return;
      }
      fail('终端消息顺序异常，请重新连接。');
    };
    ws.onerror = () => ws.close();
    ws.onclose = (event) => {
      if (ws !== socket) return;
      if (event.code === 4009)
        return fail('终端已在其他窗口打开。', 'replaced');
      if (closing) return fail('连接已断开，重新连接以确认终端状态。');
      if (event.code === 1008) return fail('终端连接被拒绝，请重新连接。');
      retry();
    };
  }

  void attach(initialKind);
  return {
    fit() {
      if (!replaying) fit();
    },
    sendInput(data: string) {
      input(data);
    },
    interrupt() {
      input('\x03');
      term.focus();
    },
    stop() {
      if (!online) return;
      closing = true;
      online = false;
      term.options.disableStdin = true;
      update({ phase: 'closing', kind });
      send({ type: 'stop' });
      timer = setTimeout(() => fail('未收到关闭确认，请重新连接。'), 10000);
    },
    restart(open?: TerminalKind) {
      detach();
      retries = 0;
      if (open) {
        sessionId = undefined;
        kind = open;
      }
      update({ phase: 'connecting', kind });
      term.focus();
      void attach(open, true);
    },
    dispose() {
      detach();
      resize.dispose();
      typing.dispose();
    },
  };
}
