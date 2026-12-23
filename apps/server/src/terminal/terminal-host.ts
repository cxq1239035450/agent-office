import { Terminal } from '@xterm/headless';
import { SerializeAddon } from '@xterm/addon-serialize';
import { spawn, type IPty } from 'node-pty';
import type { HostCommand, HostEvent } from './host-protocol';

// One disposable process per PTY: native ConPTY workers may outlive their shell.
// No HTTP listener, database, workspace registry or Office session token here.
let pty: IPty | undefined;
let screen: Terminal;
const serializer = new SerializeAddon();
let generation = 0;
let pending = 0;
let paused = false;
let stopping = false;
let exited: number | undefined;
let finished = false;

function finish(event: HostEvent) {
  if (finished) return;
  finished = true;
  if (!process.send || !process.connected) process.exit(0);
  setTimeout(() => process.exit(1), 500).unref();
  process.send(event, () => process.exit(0));
}

function stop() {
  if (stopping || finished) return;
  stopping = true;
  if (!pty) return finish({ type: 'failed' });
  // A stopped terminal must not leave a stalled console helper behind.
  setTimeout(
    () => finish({ type: 'exit', exitCode: exited ?? 1 }),
    2500,
  ).unref();
  if (exited !== undefined) return;
  try {
    if (paused) pty.resume();
    pty.kill();
  } catch {
    // A natural exit can race a stop. The onExit listener still drains output.
  }
  if (process.platform !== 'win32') {
    setTimeout(() => {
      if (exited !== undefined) return;
      try {
        pty?.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    }, 1000).unref();
  }
}

function deliver(event: HostEvent, done?: () => void) {
  if (!process.send || !process.connected || finished) return stop();
  process.send(event, (error) => {
    if (error) stop();
    else done?.();
  });
}

function release(length: number) {
  pending -= length;
  if (exited !== undefined) {
    if (!pending) finish({ type: 'exit', exitCode: exited });
  } else if (paused && pending < 64 * 1024 && !stopping) {
    paused = false;
    pty?.resume();
  }
}

function start(command: Extract<HostCommand, { type: 'start' }>) {
  const { cols, rows, file, args } = command;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  screen = new Terminal({
    cols,
    rows,
    scrollback: 500,
    allowProposedApi: true,
  });
  screen.loadAddon(serializer);
  pty = spawn(file, args, {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: process.cwd(),
    env,
    ...(process.platform === 'win32'
      ? { useConpty: true, useConptyDll: true }
      : {}),
  });
  // Interactive programs can request cursor reports even while their UI is detached.
  screen.onData((response) => {
    if (!generation && !stopping && exited === undefined) pty?.write(response);
  });
  pty.onData((data) => {
    pending += data.length;
    if (!paused && pending > 256 * 1024 && !stopping) {
      paused = true;
      pty?.pause();
    }
    // Publish only after parsing. A new client gets exactly the committed
    // screen plus later writes, never a raw replay of past terminal queries.
    screen.write(data, () => {
      if (!generation) return release(data.length);
      deliver({ type: 'data', generation, data }, () => release(data.length));
    });
  });
  pty.onExit(({ exitCode }) => {
    exited = Number.isInteger(exitCode) ? exitCode : 1;
    if (!pending) finish({ type: 'exit', exitCode: exited });
  });
  deliver({ type: 'started' });
}

process.on('disconnect', stop);
process.on('message', (command: HostCommand) => {
  if (finished || stopping) return;
  try {
    switch (command.type) {
      case 'start':
        return start(command);
      case 'bind':
        generation = command.generation;
        if (generation) {
          const { cols, rows } = screen;
          deliver({
            type: 'screen',
            generation,
            cols,
            rows,
            screen: serializer.serialize(),
          });
        }
        return;
      case 'input':
        return pty?.write(command.data);
      case 'resize':
        screen.resize(command.cols, command.rows);
        return pty?.resize(command.cols, command.rows);
      case 'stop':
        return stop();
    }
  } catch {
    if (pty) stop();
    else finish({ type: 'failed' });
  }
});
