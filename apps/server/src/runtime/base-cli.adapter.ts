import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type {
  AgentWorkStatus,
  CliProvider,
  CliRuntimeAdapter,
  HeartbeatListener,
  OfficeEventListener,
  ProviderAvailability,
  RunTaskRequest,
  RunTaskResult,
} from '@agent-office/shared';
import { prepareCliSpawn, type ResolvedCliBinary } from '../common/fs-safety';

/** Sliding-window cap for captured stdout/stderr kept in memory per run. */
export const MAX_CAPTURE_CHARS = 256_000;
/** A single NDJSON line longer than this is dropped instead of growing the line buffer forever. */
export const MAX_LINE_CHARS = 1_048_576;
const POSIX_KILL_GRACE_MS = 5_000;
const TASKKILL_TIMEOUT_MS = 5_000;

export function appendBounded(
  buf: string,
  chunk: string,
  maxChars = MAX_CAPTURE_CHARS,
): string {
  const next = buf + chunk;
  return next.length > maxChars ? next.slice(next.length - maxChars) : next;
}

/**
 * Reassembles newline-delimited JSON across stream chunks. Lines longer than `maxLineChars`
 * are discarded up to their terminating newline so a runaway line cannot exhaust memory.
 */
export class NdjsonLineBuffer {
  private pending = '';
  private discarding = false;

  constructor(private readonly maxLineChars = MAX_LINE_CHARS) {}

  get pendingLength(): number {
    return this.pending.length;
  }

  push(chunk: string): string[] {
    const lines: string[] = [];
    let start = 0;
    let newlineIdx = chunk.indexOf('\n', start);
    while (newlineIdx !== -1) {
      const piece = chunk.slice(start, newlineIdx);
      if (
        !this.discarding &&
        this.pending.length + piece.length <= this.maxLineChars
      ) {
        lines.push(this.pending + piece);
      }
      this.pending = '';
      this.discarding = false;
      start = newlineIdx + 1;
      newlineIdx = chunk.indexOf('\n', start);
    }
    const rest = chunk.slice(start);
    if (!this.discarding) {
      if (this.pending.length + rest.length > this.maxLineChars) {
        this.pending = '';
        this.discarding = true;
      } else {
        this.pending += rest;
      }
    }
    return lines;
  }

  /** Returns the unterminated trailing line (if any) and resets the buffer. */
  flush(): string | undefined {
    const tail = this.discarding ? '' : this.pending;
    this.pending = '';
    this.discarding = false;
    return tail || undefined;
  }
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    // Negative PID targets the whole process group created by `detached: true`.
    process.kill(-(child.pid as number), signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already exited
    }
  }
}

/**
 * Terminates a CLI child together with the tools it spawned (shells, MCP servers, git).
 * - Windows: `taskkill /T /F` walks the tree; resolves when taskkill exits (bounded wait).
 * - POSIX: children are spawned `detached`, so the child is a process-group leader and the
 *   group gets SIGTERM, escalated to SIGKILL if it is still alive after a grace period.
 */
export function killProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return Promise.resolve();
  if (process.platform !== 'win32') {
    signalProcessGroup(child, 'SIGTERM');
    const escalate = setTimeout(() => {
      signalProcessGroup(child, 'SIGKILL');
    }, POSIX_KILL_GRACE_MS);
    escalate.unref?.();
    if (child.exitCode !== null || child.signalCode !== null) {
      clearTimeout(escalate);
    } else {
      child.once('exit', () => clearTimeout(escalate));
    }
    return Promise.resolve();
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const fallbackKill = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited
      }
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      fallbackKill();
      finish();
    }, TASKKILL_TIMEOUT_MS);
    timer.unref?.();
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => {
      fallbackKill();
      finish();
    });
    killer.on('close', finish);
  });
}

/** Per-run event emitter that drops consecutive identical status + bubble emissions. */
export interface CoalescingEmitter {
  emit(status: AgentWorkStatus, bubbleText?: string, detail?: string): void;
  readonly lastStatus: AgentWorkStatus | null;
}

export interface StreamingRunOptions {
  request: RunTaskRequest;
  bin: ResolvedCliBinary;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Written to stdin before it is closed; stdin is always closed so CLIs never wait on it. */
  stdinPayload?: string;
  emitter: CoalescingEmitter;
  onOutput?: HeartbeatListener;
  /** Receives every complete stdout line (plus the unterminated tail at exit). */
  onLine: (line: string) => void;
  /** Current session/thread id as detected by `onLine`. */
  getSessionId: () => string | undefined;
  /** Bubble text shown when the binary cannot be launched (e.g. `codex 启动失败`). */
  launchErrorBubble: string;
  /**
   * Inspects accumulated stderr after every chunk. Returning a reason marks the run as failed
   * and kills the process tree, for prompts a headless CLI can never complete (e.g. OAuth login).
   */
  detectStderrFailure?: (stderr: string) => string | undefined;
  /**
   * Called once at exit, before success is decided. A `failure` turns a zero exit into a failed
   * run (e.g. a `turn.failed` frame); `output` replaces the raw stdout capture on success.
   */
  finalize?: (
    code: number | null,
  ) => { failure?: string; output?: string; model?: string } | void;
}

export interface CliCaptureResult {
  spawned: boolean;
  timedOut: boolean;
  /** True when `abortWhen` matched and the process was killed early. */
  aborted: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Shared spawn lifecycle for CLI adapters:
 * - Tracks children per task and per `roomId:agentId` so `stopTask`/`stopAll` can kill trees.
 * - Decodes stdout/stderr as UTF-8 streams so multibyte characters split across chunks stay intact.
 * - Keeps bounded captures and NDJSON line reassembly; ignores stdin EPIPE from early-exiting CLIs.
 * - Spawns POSIX children detached (own process group) for group kill; never detached on Windows,
 *   where `taskkill /T` already covers the tree and detaching would open a console window.
 */
export abstract class BaseCliAdapter implements CliRuntimeAdapter {
  abstract readonly provider: CliProvider;
  private readonly activeByTask = new Map<string, ChildProcess>();
  private readonly tasksByAgent = new Map<string, Set<string>>();

  abstract checkAvailable(): Promise<ProviderAvailability>;

  abstract runTask(
    request: RunTaskRequest,
    onEvent: OfficeEventListener,
    onOutput?: HeartbeatListener,
  ): Promise<RunTaskResult>;

  /** Number of CLI child processes currently tracked by this adapter. */
  get activeProcessCount(): number {
    return this.activeByTask.size;
  }

  async stopTask(
    roomId: string,
    agentId: string,
    taskId?: string,
  ): Promise<void> {
    const agentKey = `${roomId}:${agentId}`;
    const ids = taskId
      ? [taskId]
      : Array.from(this.tasksByAgent.get(agentKey) ?? []);
    const kills: Promise<void>[] = [];
    for (const id of ids) {
      const child = this.activeByTask.get(id);
      if (!child) continue;
      kills.push(killProcessTree(child));
      this.untrackProcess(agentKey, id);
    }
    await Promise.allSettled(kills);
  }

  /** Kills every tracked child process tree; used on server shutdown. */
  async stopAll(): Promise<void> {
    const children = Array.from(this.activeByTask.values());
    this.activeByTask.clear();
    this.tasksByAgent.clear();
    await Promise.allSettled(children.map((child) => killProcessTree(child)));
  }

  protected createEmitter(
    request: RunTaskRequest,
    onEvent: OfficeEventListener,
  ): CoalescingEmitter {
    let lastStatus: AgentWorkStatus | null = null;
    let lastBubble = '';
    const provider = this.provider;
    return {
      get lastStatus() {
        return lastStatus;
      },
      emit(status, bubbleText, detail) {
        const normalizedBubble = bubbleText ?? '';
        if (status === lastStatus && normalizedBubble === lastBubble) return;
        lastStatus = status;
        lastBubble = normalizedBubble;
        onEvent({
          id: randomUUID(),
          timestamp: new Date().toISOString(),
          roomId: request.room.id,
          agentId: request.agent.id,
          provider,
          taskId: request.taskId,
          status,
          bubbleText,
          detail,
        });
      },
    };
  }

  protected spawnCli(
    bin: ResolvedCliBinary,
    args: readonly string[],
    options: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      stdinPayload?: string;
    } = {},
  ): ChildProcess {
    const plan = prepareCliSpawn(bin, args);
    const child = spawn(plan.command, plan.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: plan.windowsVerbatimArguments,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    // A CLI that exits before reading stdin raises EPIPE here; the close handler reports the run.
    child.stdin?.on('error', () => {});
    if (options.stdinPayload !== undefined) {
      child.stdin?.write(options.stdinPayload);
    }
    child.stdin?.end();
    return child;
  }

  /**
   * Runs a short-lived CLI command (e.g. `--version`) and captures bounded stdout/stderr.
   * `abortWhen` is checked after every chunk; a match kills the child and resolves immediately.
   */
  protected captureCliOutput(
    bin: ResolvedCliBinary,
    args: readonly string[],
    timeoutMs = 15_000,
    abortWhen?: (stdout: string, stderr: string) => boolean,
  ): Promise<CliCaptureResult> {
    return new Promise((resolve) => {
      let child: ChildProcess;
      let out = '';
      let err = '';
      const result = (
        fields: Pick<CliCaptureResult, 'spawned' | 'code'> &
          Partial<Pick<CliCaptureResult, 'timedOut' | 'aborted'>>,
      ): CliCaptureResult => ({
        timedOut: false,
        aborted: false,
        ...fields,
        stdout: out,
        stderr: err,
      });
      try {
        child = this.spawnCli(bin, args);
      } catch {
        resolve(result({ spawned: false, code: null }));
        return;
      }
      let settled = false;
      const done = (value: CliCaptureResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        void killProcessTree(child);
        done(result({ spawned: true, timedOut: true, code: null }));
      }, timeoutMs);
      const checkAbort = () => {
        if (!settled && abortWhen?.(out, err)) {
          done(result({ spawned: true, aborted: true, code: null }));
          void killProcessTree(child);
        }
      };
      child.stdout?.on('data', (text: string) => {
        out = appendBounded(out, text);
        checkAbort();
      });
      child.stderr?.on('data', (text: string) => {
        err = appendBounded(err, text);
        checkAbort();
      });
      child.on('error', () => done(result({ spawned: false, code: null })));
      child.on('close', (code) => done(result({ spawned: true, code })));
    });
  }

  protected runStreamingTask(
    options: StreamingRunOptions,
  ): Promise<RunTaskResult> {
    const { request, emitter } = options;
    const agentKey = `${request.room.id}:${request.agent.id}`;
    const taskKey = request.taskId ?? randomUUID();

    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = this.spawnCli(options.bin, options.args, {
          cwd: options.cwd,
          env: options.env,
          stdinPayload: options.stdinPayload,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        emitter.emit('error', options.launchErrorBubble, message);
        resolve({
          success: false,
          output: '',
          sessionId: options.getSessionId(),
          error: message,
        });
        return;
      }

      this.trackProcess(agentKey, taskKey, child);
      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      const lines = new NdjsonLineBuffer();
      let lastSession = request.sessionId;
      const deliverLine = (line: string) => {
        try {
          options.onLine(line);
          const id = options.getSessionId();
          if (id && id !== lastSession) {
            request.onSessionId?.(id);
            lastSession = id;
          }
        } catch {
          // A malformed frame must never break stream consumption
        }
      };
      const finish = (result: RunTaskResult) => {
        if (settled) return;
        settled = true;
        this.untrackProcess(agentKey, taskKey, child);
        resolve(result);
      };

      child.stdout?.on('data', (text: string) => {
        stdoutBuf = appendBounded(stdoutBuf, text);
        options.onOutput?.(text, 'stdout');
        for (const line of lines.push(text)) deliverLine(line);
      });

      let runFailure: string | undefined;
      child.stderr?.on('data', (text: string) => {
        stderrBuf = appendBounded(stderrBuf, text);
        options.onOutput?.(text, 'stderr');
        if (runFailure || !options.detectStderrFailure) return;
        runFailure = options.detectStderrFailure(stderrBuf);
        if (runFailure) void killProcessTree(child);
      });

      child.on('error', (err) => {
        if (settled) return;
        emitter.emit('error', options.launchErrorBubble, err.message);
        finish({
          success: false,
          output: '',
          sessionId: options.getSessionId(),
          error: err.message,
        });
      });

      child.on('close', (code) => {
        const tail = lines.flush();
        if (tail?.trim()) deliverLine(tail);
        if (settled) return;
        let verdict: {
          failure?: string;
          output?: string;
          model?: string;
        } | void;
        try {
          verdict = options.finalize?.(code);
        } catch (err) {
          verdict = {
            failure: err instanceof Error ? err.message : String(err),
          };
        }
        const failure = runFailure ?? verdict?.failure;
        if (code === 0 && !failure) {
          emitter.emit('idle', '任务完成');
          finish({
            success: true,
            output: verdict?.output ?? stdoutBuf.trim(),
            sessionId: options.getSessionId(),
            ...(verdict?.model ? { model: verdict.model } : {}),
          });
        } else {
          emitter.emit(
            'error',
            `执行异常 (exit ${code})`,
            failure || stderrBuf.trim(),
          );
          finish({
            success: false,
            output: stdoutBuf.trim(),
            sessionId: options.getSessionId(),
            ...(verdict?.model ? { model: verdict.model } : {}),
            error:
              failure || stderrBuf.trim() || `Process exited with code ${code}`,
          });
        }
      });
    });
  }

  private trackProcess(
    agentKey: string,
    taskKey: string,
    child: ChildProcess,
  ): void {
    this.activeByTask.set(taskKey, child);
    let set = this.tasksByAgent.get(agentKey);
    if (!set) {
      set = new Set();
      this.tasksByAgent.set(agentKey, set);
    }
    set.add(taskKey);
  }

  private untrackProcess(
    agentKey: string,
    taskKey: string,
    child?: ChildProcess,
  ): void {
    if (child && this.activeByTask.get(taskKey) !== child) return;
    this.activeByTask.delete(taskKey);
    const set = this.tasksByAgent.get(agentKey);
    if (set) {
      set.delete(taskKey);
      if (set.size === 0) this.tasksByAgent.delete(agentKey);
    }
  }
}
