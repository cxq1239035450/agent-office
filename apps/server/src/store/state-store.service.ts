import {
  Inject,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { createReadStream, createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import type {
  ApprovalRequest,
  ApprovalStatus,
  TaskDetailResponse,
  TaskDetailStep,
  TaskLogRecallResult,
  TaskRecord,
  TaskStatus,
} from '@agent-office/shared';

/** Incremental spill-log writer for one running task. */
export interface TaskSpillWriter {
  /** Streamed CLI output; partial lines are held until their newline (or `close()`). */
  write(chunk: string, stream: 'stdout' | 'stderr'): void;
  /** Complete out-of-band text written immediately, bypassing partial-line buffering. */
  writeLine(text: string, stream: 'stdout' | 'stderr'): void;
  /** Flushes partial lines and resolves once the file handle is closed. Idempotent. */
  close(): Promise<void>;
}

/** A partial line longer than this is flushed as-is so spill buffering stays bounded. */
const MAX_SPILL_PARTIAL_CHARS = 64 * 1024;

function formatSpillChunk(chunk: string, stream: 'stdout' | 'stderr'): string {
  const prefix = stream === 'stderr' ? '[stderr] ' : '';
  const formatted = chunk
    .split('\n')
    .map((line, idx, arr) =>
      idx === arr.length - 1 && line === '' ? '' : `${prefix}${line}`,
    )
    .join('\n');
  if (!formatted) return '';
  return formatted.endsWith('\n') ? formatted : `${formatted}\n`;
}
export interface AgentSessionRecord {
  roomId: string;
  agentId: string;
  sessionId?: string;
  lastSummary?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  updatedAt: string;
}

@Injectable()
export class StateStoreService implements OnModuleInit, OnModuleDestroy {
  private db!: DatabaseSync;
  /** Prepared statements keyed by SQL text; `DatabaseSync.prepare` recompiles on every call. */
  private readonly statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  private stmt(sql: string): ReturnType<DatabaseSync['prepare']> {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }
  private readonly stateEvents = new EventEmitter();
  revision = 0;
  onStateChange(listener: () => void): () => void {
    this.stateEvents.on('change', listener);
    return () => { this.stateEvents.off('change', listener); };
  }
  private changed(): void { this.revision++; this.stateEvents.emit('change'); }
  snapshotTasks(): TaskRecord[] {
    return (this.stmt(`WITH ranked AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY room_id ORDER BY created_at DESC) AS room_rank, ROW_NUMBER() OVER (PARTITION BY room_id, agent_id ORDER BY created_at DESC) AS agent_rank FROM tasks) SELECT * FROM ranked WHERE room_rank <= 50 OR agent_rank = 1 OR status IN ('queued','running','waiting_approval') ORDER BY created_at DESC`).all() as Record<string, unknown>[])
      .map(row => this.mapTaskRow(row));
  }
  private readonly approvalEvents = new EventEmitter();
  readonly dataDir: string;
  readonly dbPath: string;

  constructor(
    @Optional() @Inject('AGENT_OFFICE_DATA_DIR') customDataDir?: string,
  ) {
    this.dataDir =
      customDataDir ??
      process.env.AGENT_OFFICE_DATA_DIR ??
      resolve(__dirname, '..', '..', '..', '..', 'data');
    mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = join(this.dataDir, 'agent-office.sqlite');
    this.initDatabase();
  }

  async onModuleInit(): Promise<void> {
    this.recoverInterruptedTasks();
  }

  onModuleDestroy(): void {
    this.statements.clear();
    try {
      this.db?.close();
    } catch {
      // Ignore close errors during shutdown
    }
  }

  private initDatabase(): void {
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS room_registry (
        room_id TEXT PRIMARY KEY,
        folder_path TEXT NOT NULL UNIQUE,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        route_mode TEXT NOT NULL,
        parent_task_id TEXT,
        mandate TEXT,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        log_path TEXT,
        worktree_path TEXT,
        worktree_branch TEXT,
        session_id TEXT,
        error TEXT,
        heartbeat_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_room_created
        ON tasks(room_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_tasks_status
        ON tasks(status);

      CREATE INDEX IF NOT EXISTS idx_tasks_room_parent
        ON tasks(room_id, parent_task_id);

      CREATE TABLE IF NOT EXISTS agent_sessions (
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        session_id TEXT,
        last_summary TEXT,
        worktree_path TEXT,
        worktree_branch TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (room_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        task_id TEXT,
        question TEXT NOT NULL,
        status TEXT NOT NULL,
        response_text TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_approvals_room_status
        ON approvals(room_id, status, created_at DESC);
    `);

    try {
      this.db.exec('ALTER TABLE tasks ADD COLUMN merged_at TEXT;');
    } catch {
      // Column already exists
    }
  }

  /**
   * Compute-State Separation recovery: mark tasks interrupted by process crash/restart.
   */
  recoverInterruptedTasks(): number {
    const now = new Date().toISOString();
    const stmt = this.stmt(`
      UPDATE tasks
      SET status = 'failed',
          error = COALESCE(error, '服务重启，先前运行中的子进程已中断'),
          completed_at = ?
      WHERE status IN ('queued', 'running', 'waiting_approval')
    `);
    const res = stmt.run(now);
    this.stmt(
        `UPDATE approvals
         SET status = 'rejected',
             response_text = COALESCE(response_text, '服务重启自动关闭'),
             resolved_at = ?
         WHERE status = 'pending'`,
      )
      .run(now);
    return Number(res.changes ?? 0);
  }

  // -------------------- Room Registry --------------------

  listRegisteredFolders(): string[] {
    const rows = this.stmt('SELECT folder_path FROM room_registry ORDER BY updated_at ASC')
      .all() as Array<{ folder_path: string }>;
    return rows.map((r) => r.folder_path);
  }

  upsertRegisteredRoom(roomId: string, folderPath: string): void {
    const now = new Date().toISOString();
    this.stmt(
        `INSERT INTO room_registry (room_id, folder_path, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(room_id) DO UPDATE SET
           folder_path = excluded.folder_path,
           updated_at = excluded.updated_at`,
      )
      .run(roomId, folderPath, now);
  }

  removeRegisteredRoom(roomId: string): void {
    this.stmt('DELETE FROM room_registry WHERE room_id = ?').run(roomId);
  }

  clearAllData(): void {
    this.db.exec(`
      DELETE FROM approvals;
      DELETE FROM tasks;
      DELETE FROM agent_sessions;
      DELETE FROM room_registry;
    `);
  }

  // -------------------- Tasks (CRUD + Heartbeat) --------------------

  createTask(task: TaskRecord): TaskRecord {
    this.stmt(
        `INSERT INTO tasks (
          id, room_id, agent_id, agent_name, provider, route_mode,
          parent_task_id, mandate, prompt, status, summary, log_path,
          worktree_path, worktree_branch, session_id, error,
          heartbeat_at, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.roomId,
        task.agentId,
        task.agentName,
        task.provider,
        task.routeMode,
        task.parentTaskId ?? null,
        task.mandate ?? null,
        task.prompt,
        task.status,
        task.summary ?? null,
        task.logPath ?? null,
        task.worktreePath ?? null,
        task.worktreeBranch ?? null,
        task.sessionId ?? null,
        task.error ?? null,
        task.heartbeatAt,
        task.createdAt,
        task.completedAt ?? null,
      );
    this.changed();
    return task;
  }

  updateTask(
    taskId: string,
    patch: Partial<
      Pick<
        TaskRecord,
        | 'status'
        | 'summary'
        | 'logPath'
        | 'worktreePath'
        | 'worktreeBranch'
        | 'sessionId'
        | 'mergedAt'
        | 'error'
        | 'heartbeatAt'
        | 'completedAt'
      >
    >,
  ): TaskRecord | undefined {
    const existing = this.getTask(taskId);
    if (!existing) return undefined;
    const terminal = ['completed', 'failed', 'cancelled', 'stalled'];
    if (patch.status && patch.status !== existing.status && terminal.includes(existing.status)) return existing;
    const next: TaskRecord = { ...existing, ...patch };
    this.stmt(
        `UPDATE tasks SET
          status = ?,
          summary = ?,
          log_path = ?,
          worktree_path = ?,
          worktree_branch = ?,
          session_id = ?,
          merged_at = ?,
          error = ?,
          heartbeat_at = ?,
          completed_at = ?
         WHERE id = ?`,
      )
      .run(
        next.status,
        next.summary ?? null,
        next.logPath ?? null,
        next.worktreePath ?? null,
        next.worktreeBranch ?? null,
        next.sessionId ?? null,
        next.mergedAt ?? null,
        next.error ?? null,
        next.heartbeatAt,
        next.completedAt ?? null,
        taskId,
      );
    this.changed();
    return next;
  }

  touchTaskHeartbeat(taskId: string): void {
    const now = new Date().toISOString();
    this.stmt('UPDATE tasks SET heartbeat_at = ? WHERE id = ?')
      .run(now, taskId);
  }

  getTask(taskId: string): TaskRecord | undefined {
    const row = this.stmt('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapTaskRow(row) : undefined;
  }

  listRoomTasks(roomId: string, limit = 50): TaskRecord[] {
    const rows = this.stmt(
        'SELECT * FROM tasks WHERE room_id = ? ORDER BY created_at DESC LIMIT ?',
      )
      .all(roomId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  listChildTasks(roomId: string, parentTaskId: string): TaskRecord[] {
    const rows = this.stmt(
        'SELECT * FROM tasks WHERE room_id = ? AND parent_task_id = ? ORDER BY created_at ASC',
      )
      .all(roomId, parentTaskId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  listActiveTasks(): TaskRecord[] {
    const rows = this.stmt(`SELECT * FROM tasks WHERE status IN ('queued', 'running', 'waiting_approval')`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  // -------------------- Pass-Through Agent Sessions --------------------

  getAgentSession(
    roomId: string,
    agentId: string,
  ): AgentSessionRecord | undefined {
    const row = this.stmt(
        'SELECT * FROM agent_sessions WHERE room_id = ? AND agent_id = ?',
      )
      .get(roomId, agentId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      roomId: String(row.room_id),
      agentId: String(row.agent_id),
      sessionId: row.session_id ? String(row.session_id) : undefined,
      lastSummary: row.last_summary ? String(row.last_summary) : undefined,
      worktreePath: row.worktree_path ? String(row.worktree_path) : undefined,
      worktreeBranch: row.worktree_branch
        ? String(row.worktree_branch)
        : undefined,
      updatedAt: String(row.updated_at),
    };
  }

  upsertAgentSession(record: AgentSessionRecord): void {
    this.stmt(
        `INSERT INTO agent_sessions (
          room_id, agent_id, session_id, last_summary,
          worktree_path, worktree_branch, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(room_id, agent_id) DO UPDATE SET
          session_id = COALESCE(excluded.session_id, agent_sessions.session_id),
          last_summary = COALESCE(excluded.last_summary, agent_sessions.last_summary),
          worktree_path = COALESCE(excluded.worktree_path, agent_sessions.worktree_path),
          worktree_branch = COALESCE(excluded.worktree_branch, agent_sessions.worktree_branch),
          updated_at = excluded.updated_at`,
      )
      .run(
        record.roomId,
        record.agentId,
        record.sessionId ?? null,
        record.lastSummary ?? null,
        record.worktreePath ?? null,
        record.worktreeBranch ?? null,
        record.updatedAt,
      );
  }

  clearAgentSession(roomId: string, agentId: string): void {
    this.stmt('DELETE FROM agent_sessions WHERE room_id = ? AND agent_id = ?')
      .run(roomId, agentId);
  }

  // -------------------- Approvals (Mandate / ask_user) --------------------

  createApproval(req: ApprovalRequest): ApprovalRequest {
    this.stmt(
        `INSERT INTO approvals (
          id, room_id, agent_id, agent_name, task_id,
          question, status, response_text, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        req.id,
        req.roomId,
        req.agentId,
        req.agentName,
        req.taskId ?? null,
        req.question,
        req.status,
        req.responseText ?? null,
        req.createdAt,
        req.resolvedAt ?? null,
      );
    this.changed();
    return req;
  }

  /**
   * Resolves a still-pending approval. The `status = 'pending'` guard makes resolution idempotent:
   * an already-resolved approval is returned unchanged and no resolution event is re-emitted.
   */
  resolveApproval(
    approvalId: string,
    decision: Exclude<ApprovalStatus, 'pending'>,
    responseText?: string,
  ): ApprovalRequest | undefined {
    const existing = this.getApproval(approvalId);
    if (!existing) return undefined;
    const resolvedAt = new Date().toISOString();
    const res = this.stmt(
      `UPDATE approvals
       SET status = ?, response_text = ?, resolved_at = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(decision, responseText ?? null, resolvedAt, approvalId);
    if (Number(res.changes ?? 0) === 0) return existing;
    this.changed();
    const updated = this.getApproval(approvalId);
    if (updated) {
      this.approvalEvents.emit(`resolved:${approvalId}`, updated);
    }
    return updated;
  }
  getApproval(approvalId: string): ApprovalRequest | undefined {
    const row = this.stmt('SELECT * FROM approvals WHERE id = ?')
      .get(approvalId) as Record<string, unknown> | undefined;
    return row ? this.mapApprovalRow(row) : undefined;
  }

  listRoomApprovals(
    roomId: string,
    onlyPending = false,
  ): ApprovalRequest[] {
    const sql = onlyPending
      ? `SELECT * FROM approvals WHERE room_id = ? AND status = 'pending' ORDER BY created_at DESC`
      : `SELECT * FROM approvals WHERE room_id = ? ORDER BY created_at DESC LIMIT 30`;
    const rows = this.stmt(sql).all(roomId) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapApprovalRow(r));
  }

  waitForApproval(
    approvalId: string,
    timeoutMs = 180_000,
  ): Promise<ApprovalRequest | undefined> {
    const current = this.getApproval(approvalId);
    if (!current || current.status !== 'pending') {
      return Promise.resolve(current);
    }
    return new Promise((resolvePromise) => {
      const eventName = `resolved:${approvalId}`;
      const onResolved = (updated: ApprovalRequest) => {
        clearTimeout(timer);
        resolvePromise(updated);
      };
      const timer = setTimeout(() => {
        this.approvalEvents.off(eventName, onResolved);
        resolvePromise(this.getApproval(approvalId));
      }, timeoutMs);
      this.approvalEvents.once(eventName, onResolved);
    });
  }

  // -------------------- Inline & Spill + Chain of Recall --------------------

  async initTaskSpillLog(
    roomFolderPath: string,
    task: TaskRecord,
    agentModel?: string,
  ): Promise<string> {
    const runsDir = join(roomFolderPath, '.agent-office', 'runs');
    await mkdir(runsDir, { recursive: true });
    const logPath = join(runsDir, `${task.id}.log`);
    const header = [
      `# Agent Office Task Run Log (Spill Storage)`,
      `task_id: ${task.id}`,
      `agent: ${task.agentName} (${task.agentId}) [${task.provider}${agentModel ? ` / ${agentModel}` : ''}]`,
      `route_mode: ${task.routeMode}`,
      ...(task.mandate ? [`mandate: ${task.mandate}`] : []),
      ...(task.worktreeBranch ? [`worktree_branch: ${task.worktreeBranch}`] : []),
      `created_at: ${task.createdAt}`,
      `--- PROMPT ---`,
      task.prompt,
      `--- STREAM ---`,
      '',
    ].join('\n');
    await writeFile(logPath, header, 'utf-8');
    return logPath;
  }

  private readonly activeSpillWriters = new Map<string, TaskSpillWriter>();

  /**
   * Opens the single append stream used for a task's spill log while its CLI runs. Writes are
   * ordered (one stream instead of fire-and-forget `appendFile` per chunk) and line-aligned per
   * stream, so an NDJSON frame split across chunks is still logged as one line. Callers must
   * await `close()` before anything reads the log.
   */
  openTaskSpillWriter(logPath: string): TaskSpillWriter {
    const existing = this.activeSpillWriters.get(logPath);
    if (existing) return existing;

    const out = createWriteStream(logPath, { flags: 'a', encoding: 'utf-8' });
    // Spill logging is best-effort; a disk error must not crash the task run.
    out.on('error', () => {});
    const partial: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' };
    let closing: Promise<void> | undefined;

    const writeFormatted = (text: string, stream: 'stdout' | 'stderr') => {
      const formatted = formatSpillChunk(text, stream);
      if (formatted && !out.destroyed) out.write(formatted);
    };

    const writer: TaskSpillWriter = {
      write: (chunk, stream) => {
        if (closing) return;
        const combined = partial[stream] + chunk;
        const lastNewline = combined.lastIndexOf('\n');
        if (lastNewline === -1) {
          if (combined.length > MAX_SPILL_PARTIAL_CHARS) {
            partial[stream] = '';
            writeFormatted(combined, stream);
          } else {
            partial[stream] = combined;
          }
          return;
        }
        partial[stream] = combined.slice(lastNewline + 1);
        writeFormatted(combined.slice(0, lastNewline + 1), stream);
      },
      writeLine: (text, stream) => {
        if (closing) return;
        writeFormatted(text, stream);
      },
      close: () => {
        if (!closing) {
          closing = new Promise<void>((resolvePromise) => {
            for (const stream of ['stdout', 'stderr'] as const) {
              if (partial[stream]) {
                writeFormatted(partial[stream], stream);
                partial[stream] = '';
              }
            }
            if (out.closed) {
              resolvePromise();
              return;
            }
            out.once('close', () => resolvePromise());
            out.end();
          }).finally(() => {
            if (this.activeSpillWriters.get(logPath) === writer) {
              this.activeSpillWriters.delete(logPath);
            }
          });
        }
        return closing;
      },
    };
    this.activeSpillWriters.set(logPath, writer);
    return writer;
  }

  /**
   * Appends out-of-band lines (e.g. barrier notices). Routed through the task's open spill writer
   * when one exists so they keep their order relative to streamed CLI output.
   */
  async appendTaskSpillLog(
    logPath: string,
    chunk: string,
    stream: 'stdout' | 'stderr',
  ): Promise<void> {
    const active = this.activeSpillWriters.get(logPath);
    if (active) {
      active.writeLine(chunk, stream);
      return;
    }
    const formatted = formatSpillChunk(chunk, stream);
    if (!formatted) return;
    await appendFile(logPath, formatted, 'utf-8');
  }
  /**
   * Builds a high-signal Inline Summary from raw CLI NDJSON / stdout
   * while full details remain spilled in `.agent-office/runs/<taskId>.log`.
   */
  buildInlineSummary(rawOutput: string, maxChars = 600): string {
    if (!rawOutput.trim()) return '(无文本输出，详见溢写日志)';
    const extractedMessages: string[] = [];
    const plainLines: string[] = [];

    for (const line of rawOutput.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          const textCandidate =
            (typeof obj.text === 'string' && obj.text) ||
            (typeof obj.content === 'string' && obj.content) ||
            (typeof obj.message === 'string' && obj.message) ||
            (typeof obj.result === 'string' && obj.result) ||
            ((obj.item as Record<string, unknown> | undefined)?.type !==
              'reasoning' &&
              typeof (obj.item as Record<string, unknown> | undefined)?.text ===
                'string' &&
              String((obj.item as Record<string, unknown>).text));
          if (textCandidate) {
            extractedMessages.push(textCandidate.trim());
          }
          continue;
        } catch {
          // Fall through as plain line
        }
      }
      plainLines.push(trimmed);
    }

    const combined =
      extractedMessages.length > 0
        ? extractedMessages[extractedMessages.length - 1]
        : plainLines.slice(-15).join('\n');

    // Strip large fenced code blocks from inline card preview; full code stays in spill log
    const concise = combined
      .replace(/```[\s\S]*?```/g, '[完整代码已生成，点击「查看日志」或查看工作区文件]')
      .trim();
    const finalText = concise || combined;

    if (finalText.length <= maxChars) return finalText;
    return `${finalText.slice(0, maxChars - 1)}…`;
  }

  /**
   * Chain of Recall: selectively expand spilled log slices or search matches by taskId.
   */
  async recallTaskLog(
    task: TaskRecord,
    opts?: { offsetLines?: number; limitLines?: number; grep?: string },
  ): Promise<TaskLogRecallResult> {
    const rawOffset = Number(opts?.offsetLines ?? 0);
    const rawLimit = Number(opts?.limitLines ?? 80);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    const limit = Number.isFinite(rawLimit)
      ? Math.min(400, Math.max(1, Math.floor(rawLimit)))
      : 80;

    if (!task.logPath || !existsSync(task.logPath)) {
      return {
        taskId: task.id,
        logPath: task.logPath ?? '',
        totalLines: 0,
        matchedLines: 0,
        offsetLines: offset,
        limitLines: limit,
        lines: [],
      };
    }

    const needle = opts?.grep?.trim().toLowerCase();
    const lines: string[] = [];
    let totalLines = 0;
    let matchedLines = 0;

    const stream = createReadStream(task.logPath, { encoding: 'utf-8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        totalLines += 1;
        const formatted = `[L${totalLines}] ${line}`;
        if (needle && !formatted.toLowerCase().includes(needle)) {
          continue;
        }
        if (matchedLines >= offset && lines.length < limit) {
          lines.push(
            formatted.length > 2000 ? `${formatted.slice(0, 2000)}…` : formatted,
          );
        }
        matchedLines += 1;
      }
    } finally {
      rl.close();
      stream.destroy();
    }

    return {
      taskId: task.id,
      logPath: task.logPath,
      totalLines,
      matchedLines,
      offsetLines: offset,
      limitLines: limit,
      lines,
    };
  }

  /**
   * Reconstructs the complete, un-truncated assistant report, tool steps, and token usage
   * by streaming `.agent-office/runs/<taskId>.log` via `readline`.
   */
  async extractTaskDetail(task: TaskRecord): Promise<TaskDetailResponse> {
    if (!task.logPath || !existsSync(task.logPath)) {
      const fallback = task.summary || task.error || '(暂无详细输出记录)';
      return {
        task,
        fullResponse: fallback,
        messages: task.summary ? [task.summary] : [],
        steps: [],
      };
    }

    const messages: string[] = [];
    const plainOutLines: string[] = [];
    const stepMap = new Map<string, TaskDetailStep>();
    let usage: TaskDetailResponse['usage'];
    let inStreamSection = false;

    const stripReflectionComments = (txt: string) =>
      txt
        .replace(/<!--\s*(?:MEMORY_NOTE|SHARED_MEMORY|PLAYBOOK_RULE):[\s\S]*?-->/gi, '')
        .trim();

    const stream = createReadStream(task.logPath, { encoding: 'utf-8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const rawLine of rl) {
        if (!inStreamSection) {
          if (rawLine.trim() === '--- STREAM ---') {
            inStreamSection = true;
          }
          continue;
        }
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('[stderr]')) continue;

        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
          try {
            const obj = JSON.parse(trimmed) as Record<string, unknown>;
            const evType = String(obj.type ?? '');

            if (evType === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
              const u = obj.usage as Record<string, unknown>;
              usage = {
                inputTokens:
                  typeof u.input_tokens === 'number' ? u.input_tokens : undefined,
                cachedInputTokens:
                  typeof u.cached_input_tokens === 'number'
                    ? u.cached_input_tokens
                    : undefined,
                outputTokens:
                  typeof u.output_tokens === 'number' ? u.output_tokens : undefined,
              };
              continue;
            }

            const item = obj.item as Record<string, unknown> | undefined;
            if (item && typeof item === 'object') {
              const itemId = String(item.id ?? `step-${stepMap.size + 1}`);
              const itemType = String(item.type ?? '');

              if (itemType === 'agent_message' && typeof item.text === 'string') {
                if (evType === 'item.completed' || !evType.startsWith('item.')) {
                  const cleanMsg = stripReflectionComments(item.text);
                  if (cleanMsg) messages.push(cleanMsg);
                }
              } else if (itemType === 'command_execution') {
                const cmdStr = String(item.command ?? '').trim();
                const shortCmd = cmdStr
                  .replace(/^"[^"]*powershell\.exe"\s+-Command\s+/i, '')
                  .replace(/^\/bin\/(?:ba)?sh\s+-lc\s+/i, '')
                  .slice(0, 140);
                stepMap.set(itemId, {
                  id: itemId,
                  kind: 'command',
                  title: shortCmd || '执行终端命令',
                  status: evType === 'item.completed' ? 'done' : 'running',
                });
              } else if (itemType === 'mcp_tool_call') {
                const srv = String(item.server ?? '');
                const tool = String(item.tool ?? item.name ?? 'tool');
                stepMap.set(itemId, {
                  id: itemId,
                  kind: 'mcp',
                  title: srv ? `${srv} · ${tool}` : tool,
                  status: evType === 'item.completed' ? 'done' : 'running',
                });
              }
              continue;
            }

            // Antigravity / generic stream-json message fallback
            const directText =
              (typeof obj.result === 'string' && obj.result) ||
              (typeof obj.text === 'string' && obj.text) ||
              (typeof obj.content === 'string' && obj.content) ||
              (typeof obj.message === 'string' && obj.message);
            if (directText) {
              const cleanMsg = stripReflectionComments(directText);
              if (cleanMsg) messages.push(cleanMsg);
            } else if (evType.includes('tool')) {
              const id = `agy-tool-${stepMap.size + 1}`;
              stepMap.set(id, {
                id,
                kind: 'mcp',
                title: String(obj.name ?? '调用工具'),
                status: 'done',
              });
            }
            continue;
          } catch {
            // Non-JSON line
          }
        }

        if (plainOutLines.length < 400) {
          plainOutLines.push(rawLine);
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }

    const fullResponse =
      messages.length > 0
        ? messages[messages.length - 1]
        : plainOutLines.length > 0
          ? stripReflectionComments(plainOutLines.join('\n'))
          : task.summary || task.error || '(暂无输出内容)';

    return {
      task,
      fullResponse,
      messages,
      steps: Array.from(stepMap.values()),
      usage,
    };
  }

  /**
   * Batch lookup by primary key in a single query (`json_each` keeps one cached statement for any
   * list size). Returns tasks in the order of `ids`, skipping unknown ids.
   */
  getTasksByIds(ids: readonly string[]): TaskRecord[] {
    const unique = Array.from(new Set(ids));
    if (unique.length === 0) return [];
    const rows = this.stmt(
      'SELECT * FROM tasks WHERE id IN (SELECT value FROM json_each(?))',
    ).all(JSON.stringify(unique)) as Array<Record<string, unknown>>;
    const byId = new Map<string, TaskRecord>();
    for (const row of rows) {
      const task = this.mapTaskRow(row);
      byId.set(task.id, task);
    }
    return unique
      .map((id) => byId.get(id))
      .filter((t): t is TaskRecord => Boolean(t));
  }

  /** Registered rooms (`room_id` + absolute `folder_path`), oldest registration first. */
  listRegisteredRooms(): Array<{ roomId: string; folderPath: string }> {
    const rows = this.stmt(
      'SELECT room_id, folder_path FROM room_registry ORDER BY updated_at ASC',
    ).all() as Array<{ room_id: string; folder_path: string }>;
    return rows.map((r) => ({ roomId: r.room_id, folderPath: r.folder_path }));
  }

  /** Tasks owning a worktree whose changes were merged before `mergedBeforeIso`. */
  listMergedWorktreeTasks(mergedBeforeIso: string): TaskRecord[] {
    const rows = this.stmt(
      `SELECT * FROM tasks
       WHERE merged_at IS NOT NULL AND merged_at < ? AND worktree_path IS NOT NULL
       ORDER BY merged_at ASC`,
    ).all(mergedBeforeIso) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  /** Every task (any status) that ran inside the given worktree directory, newest first. */
  listTasksByWorktreePath(worktreePath: string): TaskRecord[] {
    const rows = this.stmt(
      'SELECT * FROM tasks WHERE worktree_path = ? ORDER BY created_at DESC',
    ).all(worktreePath) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }
  private mapTaskRow(row: Record<string, unknown>): TaskRecord {
    return {
      id: String(row.id),
      roomId: String(row.room_id),
      agentId: String(row.agent_id),
      agentName: String(row.agent_name),
      provider: row.provider as TaskRecord['provider'],
      routeMode: row.route_mode as TaskRecord['routeMode'],
      parentTaskId: row.parent_task_id ? String(row.parent_task_id) : undefined,
      mandate: row.mandate ? String(row.mandate) : undefined,
      prompt: String(row.prompt),
      status: row.status as TaskStatus,
      summary: row.summary ? String(row.summary) : undefined,
      logPath: row.log_path ? String(row.log_path) : undefined,
      worktreePath: row.worktree_path ? String(row.worktree_path) : undefined,
      worktreeBranch: row.worktree_branch
        ? String(row.worktree_branch)
        : undefined,
      sessionId: row.session_id ? String(row.session_id) : undefined,
      mergedAt: row.merged_at ? String(row.merged_at) : undefined,
      error: row.error ? String(row.error) : undefined,
      heartbeatAt: String(row.heartbeat_at),
      createdAt: String(row.created_at),
      completedAt: row.completed_at ? String(row.completed_at) : undefined,
    };
  }

  private mapApprovalRow(row: Record<string, unknown>): ApprovalRequest {
    return {
      id: String(row.id),
      roomId: String(row.room_id),
      agentId: String(row.agent_id),
      agentName: String(row.agent_name),
      taskId: row.task_id ? String(row.task_id) : undefined,
      question: String(row.question),
      status: row.status as ApprovalStatus,
      responseText: row.response_text ? String(row.response_text) : undefined,
      createdAt: String(row.created_at),
      resolvedAt: row.resolved_at ? String(row.resolved_at) : undefined,
    };
  }

  /** Pending approvals across every room (newest first) in one query, for snapshot projection. */
  listPendingApprovals(): ApprovalRequest[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapApprovalRow(r));
  }
}
