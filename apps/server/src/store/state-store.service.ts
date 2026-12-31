import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { swarmText } from '../runtime/collaboration-protocol';
import { EventEmitter } from 'node:events';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
} from 'node:fs';
import { appendFile, mkdir, open, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import type {
  DispatchTaskRequest,
  GoalHistoryPage,
  GoalListItem,
  GoalListPage,
  RoomConfig,
  ApprovalRequest,
  ApprovalStatus,
  TaskDetailResponse,
  TaskDetailStep,
  TaskHandoffLineage,
  TaskHandoffMetadata,
  TaskLineageNode,
  TaskLogRecallResult,
  TaskRecord,
  TaskStatus,
  WorktreeDiffFile,
} from '@agent-office/shared';
import {
  extractFinalMessage,
  isRuntimeLogLine,
  parseDeliveryReport,
  stripHandoffNoise,
} from '../runtime/team-brief';

function parseJsonSafe<T>(value: unknown): T | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

function previewText(text: string | undefined, max: number): string {
  const clean = stripHandoffNoise(text).replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function toLineageNode(task: TaskRecord): TaskLineageNode {
  const promptPreview = task.reviewOf
    ? '独立复查'
    : task.reworkOf
      ? '按复查意见返工'
      : task.routeMode === 'router' && task.parentTaskId
        ? '汇总团队回执'
        : previewText(task.prompt, 140);
  const parsed = parseDeliveryReport(task.report ?? task.summary);
  const summaryRaw = parsed?.conclusion ?? task.summary;
  return {
    id: task.id,
    agentId: task.agentId,
    agentName: task.agentName,
    routeMode: task.routeMode,
    status: task.status,
    promptPreview,
    summaryPreview:
      !task.reviewOf && summaryRaw ? previewText(summaryRaw, 160) : undefined,
    worktreeBranch: task.worktreeBranch,
    changedFilesCount: task.changedFiles?.length,
    ...(task.integratedFrom?.length
      ? { integratedFromCount: task.integratedFrom.length }
      : {}),
    reviewStatus: task.review?.status,
    reviewRound: task.review?.round,
    mergedAt: task.mergedAt,
    createdAt: task.createdAt,
    completedAt: task.completedAt,
  };
}

function parseIdList(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string')
      : undefined;
  } catch {
    return undefined;
  }
}

function addMissingColumns(
  db: DatabaseSync,
  table: 'tasks' | 'approvals',
  columns: readonly string[],
): void {
  const present = new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => row.name),
  );
  for (const column of columns) {
    if (!present.has(column))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
  }
}

/**
 * Append-only schema steps. A step's position plus one is the `PRAGMA user_version` stored once
 * it has run, so each step runs exactly once per database file. Never edit or reorder a released
 * step; append a new one.
 */
const SCHEMA_MIGRATIONS: ReadonlyArray<(db: DatabaseSync) => void> = [
  // Files written before versioning carry version 0 and any subset of these columns.
  (db) => {
    addMissingColumns(db, 'tasks', [
      'merged_at',
      'model',
      'reasoning_effort',
      'review_of',
      'rework_of',
      'review_json',
      'depends_on',
      'report',
      'handoff_json',
      'changed_files_json',
      'collaboration_json',
      'integrated_from_json',
      'dispatch_json',
      'started_at',
    ]);
    addMissingColumns(db, 'approvals', ['expires_at']);
  },
  (db) => addMissingColumns(db, 'tasks', ['peer_json']),
  (db) => addMissingColumns(db, 'tasks', ['engine_failure_json']),
  (db) => {
    // Existing root tasks already represent one user goal each. Never infer a link from
    // a reused CLI session, a similar prompt or a shared branch.
    addMissingColumns(db, 'tasks', ['goal_id']);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_goal_activity ON tasks(created_at)
        WHERE parent_task_id IS NULL AND review_of IS NULL AND rework_of IS NULL
          AND route_mode <> 'delegated';
      CREATE INDEX IF NOT EXISTS idx_tasks_room_goal_created
        ON tasks(room_id, goal_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_room_origin
        ON tasks(room_id, COALESCE(review_of, rework_of, parent_task_id, goal_id));
    `);
  },
];

/** Schema version this build writes to `PRAGMA user_version`. */
export const SCHEMA_VERSION = SCHEMA_MIGRATIONS.length;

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

/** Incremental parse progress for one task spill log; `offset` always sits just past a newline. */
interface TaskDetailParseState {
  offset: number;
  inStreamSection: boolean;
  messages: string[];
  plainOutLines: string[];
  steps: Map<string, TaskDetailStep>;
  usage?: TaskDetailResponse['usage'];
}

const stripReflectionComments = (txt: string) =>
  txt
    .replace(
      /<!--\s*(?:MEMORY_NOTE|SHARED_MEMORY|PLAYBOOK_RULE):[\s\S]*?-->/gi,
      '',
    )
    .trim();

@Injectable()
export class StateStoreService implements OnModuleInit, OnModuleDestroy {
  private db!: DatabaseSync;
  /** Prepared statements keyed by SQL text; `DatabaseSync.prepare` recompiles on every call. */
  private readonly statements = new Map<
    string,
    ReturnType<DatabaseSync['prepare']>
  >();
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
    return () => {
      this.stateEvents.off('change', listener);
    };
  }
  notifyStateChange(): void {
    this.changed();
  }
  private changed(): void {
    this.revision++;
    this.stateEvents.emit('change');
  }
  snapshotTasks(): TaskRecord[] {
    // Keep long prompts, responses and reports out of both window sorts.
    return (
      this.stmt(
        `WITH ranked AS (SELECT rowid AS task_row,
      ROW_NUMBER() OVER (PARTITION BY room_id ORDER BY created_at DESC, rowid DESC) AS room_rank,
      ROW_NUMBER() OVER (PARTITION BY room_id, agent_id ORDER BY created_at DESC, rowid DESC) AS agent_rank,
      status IN ('queued','running','waiting_approval','interrupted') OR
        json_extract(review_json, '$.status') IN ('pending','reviewing','reworking') AS active
      FROM tasks)
      SELECT * FROM tasks WHERE rowid IN (
        SELECT task_row FROM ranked WHERE room_rank <= 50 OR agent_rank = 1 OR active
      ) ORDER BY created_at DESC, rowid DESC`,
      ).all() as Record<string, unknown>[]
    ).map((row) => this.mapTaskRow(row));
  }
  private readonly approvalEvents = new EventEmitter();
  private static readonly TASK_DETAIL_CACHE_LIMIT = 64;
  private readonly taskDetailCache = new Map<string, TaskDetailParseState>();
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

  /** Read private queue inputs independently of the public task projection. */
  dispatchSettings(id: string): SavedDispatch | undefined {
    const json = this.stmt('SELECT dispatch_json FROM tasks WHERE id = ?').get(
      id,
    )?.dispatch_json;
    if (typeof json !== 'string') return;
    const saved = JSON.parse(json) as SavedDispatch;
    if (!saved || typeof saved.signature !== 'string')
      throw new Error('无法核对派单设置。');
    return saved;
  }

  /** Compare-and-set before awaiting checkout validation to prevent two clients resuming the same task. */
  claimInterrupted(id: string, roomId: string): boolean {
    const result = this.stmt(
      `UPDATE tasks SET status='queued', started_at=COALESCE(started_at,heartbeat_at),
      heartbeat_at=?, error=NULL, completed_at=NULL, summary='等待继续执行'
      WHERE id=? AND room_id=? AND status='interrupted' AND merged_at IS NULL`,
    ).run(new Date().toISOString(), id, roomId);
    if (result.changes) this.changed();
    return result.changes === 1;
  }

  /** Do not silently reuse an interrupted thread or checkout for the next unrelated task. */
  interruptedSession(
    roomId: string,
    agentId: string,
    session: AgentSessionRecord,
  ): boolean {
    return !!this.stmt(
      `SELECT 1 FROM tasks WHERE room_id=? AND agent_id=? AND
      (status='interrupted' OR (status='queued' AND started_at IS NOT NULL)) AND
      (session_id=? OR worktree_path=?) LIMIT 1`,
    ).get(
      roomId,
      agentId,
      session.sessionId ?? null,
      session.worktreePath ?? null,
    );
  }

  listQueuedTasks(): TaskRecord[] {
    return this.stmt(
      "SELECT * FROM tasks WHERE status = 'queued' ORDER BY created_at, rowid",
    )
      .all()
      .map((row) => this.mapTaskRow(row));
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

    this.migrate();
  }

  /** Runs each pending schema step in its own transaction together with its version stamp. */
  private migrate(): void {
    const current = Number(
      this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0,
    );
    if (current > SCHEMA_VERSION) {
      // Written by a newer build. Its steps only add tables and columns, so keep its stamp
      // instead of rewinding it and replaying them on the next upgrade.
      Logger.warn(
        `数据库版本 ${current} 高于当前程序支持的 ${SCHEMA_VERSION}，按兼容方式打开。`,
        StateStoreService.name,
      );
      return;
    }
    for (let version = current; version < SCHEMA_VERSION; version++) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        SCHEMA_MIGRATIONS[version](this.db);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
  }

  /** Keep untouched FIFO entries. Controller-owned work may never replay independently. */
  recoverInterruptedTasks(): number {
    const now = new Date().toISOString();
    const res = this.stmt(
      `
      UPDATE tasks SET status = 'interrupted', heartbeat_at = ?, completed_at = NULL,
        started_at = COALESCE(started_at, heartbeat_at),
        summary = '服务重启，任务已中断',
        error = CASE
          WHEN review_of IS NOT NULL OR rework_of IS NOT NULL THEN '请核对原任务的工作树并重新复查。'
          WHEN json_extract(collaboration_json, '$.step') IS NOT NULL THEN '协作步骤已中断，请从上级任务处理。'
          WHEN status='queued' AND dispatch_json IS NULL THEN '旧版排队任务缺少原执行设置，请核对后手动继续。'
          WHEN status = 'waiting_approval' THEN '上次审批已关闭。继续执行时必须重新申请，不能视为已批准。'
          ELSE '请核对已有进度后继续执行。' END
      WHERE status IN ('running','waiting_approval')
        OR (status='queued' AND (dispatch_json IS NULL OR started_at IS NOT NULL OR review_of IS NOT NULL
          OR rework_of IS NOT NULL OR json_extract(collaboration_json, '$.step') IS NOT NULL))
    `,
    ).run(now);
    // Never replay a write after a crash. Keep the checkout and let the user recheck it.
    this.stmt(
      `UPDATE tasks SET review_json = json_set(review_json,
      '$.status', 'blocked', '$.decisionBy', 'user', '$.updatedAt', ?, '$.projectChecking', json('false'),
      '$.issues', json_array('服务重启中断了复查或返工，请核对当前改动后重新复查。'))
      WHERE json_extract(review_json, '$.status') IN ('pending','reviewing','reworking')`,
    ).run(now);
    this.stmt(
      `UPDATE approvals
         SET status = 'rejected',
             response_text = COALESCE(response_text, '服务重启自动关闭'),
             resolved_at = ?
         WHERE status = 'pending'`,
    ).run(now);
    return Number(res.changes ?? 0);
  }

  // -------------------- Room Registry --------------------

  listRegisteredFolders(): string[] {
    const rows = this.stmt(
      'SELECT folder_path FROM room_registry ORDER BY updated_at ASC',
    ).all() as Array<{ folder_path: string }>;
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
    ).run(roomId, folderPath, now);
  }

  removeRegisteredRoom(roomId: string): void {
    this.stmt('DELETE FROM room_registry WHERE room_id = ?').run(roomId);
  }

  clearAllData(): void {
    if (
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'office_workflow_runs'",
        )
        .get()
    ) {
      if (
        this.db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'office_workflow_inputs'",
          )
          .get()
      ) {
        this.db.exec('DELETE FROM office_workflow_inputs');
      }
      this.db.exec('DELETE FROM office_workflow_runs');
    }
    this.db.exec(`
      DELETE FROM approvals;
      DELETE FROM tasks;
      DELETE FROM agent_sessions;
      DELETE FROM room_registry;
    `);
  }

  // -------------------- Tasks (CRUD + Heartbeat) --------------------

  createTask(task: TaskRecord, dispatch?: SavedDispatch): TaskRecord {
    this.stmt(
      `INSERT INTO tasks (
          id, room_id, agent_id, agent_name, provider, route_mode,
          parent_task_id, mandate, prompt, status, summary, log_path,
          worktree_path, worktree_branch, session_id, error,
          heartbeat_at, created_at, completed_at, model, reasoning_effort, review_of, rework_of, review_json,
          depends_on, report, handoff_json, changed_files_json, collaboration_json, integrated_from_json, dispatch_json, started_at, peer_json, engine_failure_json, goal_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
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
      task.model ?? null,
      task.reasoningEffort ?? null,
      task.reviewOf ?? null,
      task.reworkOf ?? null,
      task.review ? JSON.stringify(task.review) : null,
      task.dependsOn?.length ? JSON.stringify(task.dependsOn) : null,
      task.report ?? null,
      task.handoff ? JSON.stringify(task.handoff) : null,
      task.changedFiles?.length ? JSON.stringify(task.changedFiles) : null,
      task.collaboration ? JSON.stringify(task.collaboration) : null,
      task.integratedFrom?.length ? JSON.stringify(task.integratedFrom) : null,
      dispatch ? JSON.stringify(dispatch) : null,
      task.status === 'queued' ? null : task.createdAt,
      task.peer ? JSON.stringify(task.peer) : null,
      task.engineFailure ? JSON.stringify(task.engineFailure) : null,
      task.goalId ?? null,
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
        | 'model'
        | 'summary'
        | 'logPath'
        | 'worktreePath'
        | 'worktreeBranch'
        | 'sessionId'
        | 'mergedAt'
        | 'review'
        | 'error'
        | 'heartbeatAt'
        | 'completedAt'
        | 'report'
        | 'handoff'
        | 'changedFiles'
        | 'collaboration'
        | 'integratedFrom'
        | 'engineFailure'
      >
    >,
  ): TaskRecord | undefined {
    const existing = this.getTask(taskId);
    if (!existing) return undefined;
    const terminal = ['completed', 'failed', 'cancelled', 'stalled'];
    if (
      patch.status &&
      patch.status !== existing.status &&
      terminal.includes(existing.status)
    )
      return existing;
    // Only claimInterrupted may reopen a paused task. A late process exit cannot overwrite that pause.
    if (
      existing.status === 'interrupted' &&
      patch.status &&
      !['interrupted', 'cancelled'].includes(patch.status)
    )
      return existing;
    // Allow runtime backfill of `model` only when no model was recorded at dispatch.
    const nextModel = existing.model?.trim() ? existing.model : patch.model;
    const next: TaskRecord = { ...existing, ...patch, model: nextModel };
    this.stmt(
      `UPDATE tasks SET
          status = ?,
          model = ?,
          summary = ?,
          log_path = ?,
          worktree_path = ?,
          worktree_branch = ?,
          session_id = ?,
          merged_at = ?,
          review_json = ?,
          error = ?,
          heartbeat_at = ?,
          completed_at = ?,
          report = ?,
          handoff_json = ?,
          changed_files_json = ?,
          collaboration_json = ?,
          integrated_from_json = ?,
          engine_failure_json = ?,
          started_at = COALESCE(started_at, ?)
         WHERE id = ?`,
    ).run(
      next.status,
      next.model ?? null,
      next.summary ?? null,
      next.logPath ?? null,
      next.worktreePath ?? null,
      next.worktreeBranch ?? null,
      next.sessionId ?? null,
      next.mergedAt ?? null,
      next.review ? JSON.stringify(next.review) : null,
      next.error ?? null,
      next.heartbeatAt,
      next.completedAt ?? null,
      next.report ?? null,
      next.handoff ? JSON.stringify(next.handoff) : null,
      next.changedFiles?.length ? JSON.stringify(next.changedFiles) : null,
      next.collaboration ? JSON.stringify(next.collaboration) : null,
      next.integratedFrom?.length ? JSON.stringify(next.integratedFrom) : null,
      next.engineFailure ? JSON.stringify(next.engineFailure) : null,
      next.status === 'running' ? next.heartbeatAt : null,
      taskId,
    );
    this.changed();
    return next;
  }

  touchTaskHeartbeat(taskId: string): void {
    const now = new Date().toISOString();
    this.stmt('UPDATE tasks SET heartbeat_at = ? WHERE id = ?').run(
      now,
      taskId,
    );
  }

  getTask(taskId: string): TaskRecord | undefined {
    const row = this.stmt('SELECT * FROM tasks WHERE id = ?').get(taskId) as
      Record<string, unknown> | undefined;
    return row ? this.mapTaskRow(row) : undefined;
  }

  /** The sidebar searches user instructions only. No logs or generated prompts enter the index. */
  listGoals(
    rooms: readonly RoomConfig[],
    query: string,
    limit: number,
    before?: string,
  ): GoalListPage {
    if (!rooms.length) return { items: [] };
    const term = query.trim().toLowerCase();
    const scope = rooms.map((room) => ({
      id: room.id,
      match: Boolean(term && room.name.toLowerCase().includes(term)),
    }));
    // Walk the partial index newest first. Stop when we have one page of
    // distinct goals, counting replies only for the visible rows. Search all
    // turns for matches before choosing the latest instruction of each goal.
    const rows = this.stmt(
      `
      WITH visible AS (
        SELECT json_extract(value, '$.id') AS room_id,
               json_extract(value, '$.match') AS matches
        FROM json_each(?)
      )
      SELECT root.id, root.room_id, root.agent_id, root.agent_name, substr(root.prompt, 1, 240) AS title,
             last.id AS last_id, last.created_at, last.status,
             1 + (SELECT count(*) FROM tasks reply
                  WHERE reply.room_id = root.room_id AND reply.goal_id = root.id) AS total
      FROM tasks last INDEXED BY idx_tasks_goal_activity
      JOIN tasks root ON root.id = COALESCE(last.goal_id, last.id) AND root.room_id = last.room_id
      WHERE last.parent_task_id IS NULL AND last.review_of IS NULL AND last.rework_of IS NULL
        AND last.route_mode <> 'delegated'
        AND last.room_id IN (SELECT room_id FROM visible)
        AND (? IS NULL OR (last.created_at, last.rowid) < (SELECT created_at, rowid FROM tasks WHERE id = ?))
        AND (? = '' OR (last.room_id, COALESCE(last.goal_id, last.id)) IN (
          SELECT t.room_id, COALESCE(t.goal_id, t.id)
          FROM visible v JOIN tasks t ON t.room_id = v.room_id
          WHERE t.parent_task_id IS NULL AND t.review_of IS NULL AND t.rework_of IS NULL
            AND t.route_mode <> 'delegated'
            AND (v.matches OR instr(lower(t.prompt), ?) OR instr(lower(t.agent_name), ?))
        ))
        AND (last.created_at, last.rowid) >= (root.created_at, root.rowid)
        AND NOT EXISTS (
          SELECT 1 FROM tasks newer
          WHERE newer.room_id = root.room_id AND newer.goal_id = root.id
            AND (newer.created_at, newer.rowid) > (last.created_at, last.rowid)
        )
      ORDER BY last.created_at DESC, last.rowid DESC LIMIT ?
    `,
    ).all(
      JSON.stringify(scope),
      before ?? null,
      before ?? null,
      term,
      term,
      term,
      limit + 1,
    );
    const items: GoalListItem[] = rows.slice(0, limit).map((row) => ({
      id: String(row.id),
      roomId: String(row.room_id),
      agentId: String(row.agent_id),
      agentName: String(row.agent_name),
      prompt: String(row.title).replace(/\s+/g, ' ').trim(),
      latestId: String(row.last_id),
      latestAt: String(row.created_at),
      status: String(row.status) as TaskStatus,
      turnCount: Number(row.total),
    }));
    return {
      items,
      before: rows.length > limit ? items.at(-1)?.latestId : undefined,
    };
  }

  /** The lead's general chat can only pick up direct assignments made in general chat. */
  recentMemberTurns(roomId: string, limit: number): TaskRecord[] {
    return this.stmt(
      `
      SELECT * FROM tasks
      WHERE room_id = ? AND parent_task_id IS NULL AND review_of IS NULL AND rework_of IS NULL
        AND goal_id IS NULL AND route_mode <> 'delegated'
        AND COALESCE(json_extract(dispatch_json, '$.newGoal'), 0) = 0
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `,
    )
      .all(roomId, limit)
      .map((row) => this.mapTaskRow(row));
  }

  /** Find the scoped user instruction behind an assignment, callback or review.
   * Keep this inherited context separate from the links used for routing and approvals. */
  enclosingGoalTurn(roomId: string, sourceId: string): string | undefined {
    const row = this.stmt(
      `
      WITH RECURSIVE sources(id) AS (
        SELECT id FROM tasks WHERE room_id = ? AND id = ?
        UNION
        SELECT COALESCE(t.review_of,t.rework_of,t.parent_task_id)
        FROM sources s JOIN tasks t ON s.id = t.id AND t.room_id = ?
      )
      SELECT t.id FROM sources s JOIN tasks t ON t.id = s.id
      WHERE t.room_id = ? AND (t.goal_id IS NOT NULL OR json_extract(t.dispatch_json, '$.newGoal') = 1)
      LIMIT 1
    `,
    ).get(roomId, sourceId, roomId, roomId);
    return row ? String(row.id) : undefined;
  }

  /** Traverse real links only, always constrained by room. UNION also terminates malformed cycles. */
  goalHistory(
    root: TaskRecord,
    limit: number,
    before?: string,
  ): GoalHistoryPage {
    const rows = this.stmt(
      `
      WITH RECURSIVE members(id) AS (
        SELECT id FROM tasks WHERE room_id = ? AND id = ?
        UNION
        -- Drive the lookup from each parent. Unary + removes the TEXT affinity
        -- so SQLite can use both columns of the expression index, without coercing the id.
        SELECT t.id FROM members m CROSS JOIN tasks t
          ON t.room_id = ? AND COALESCE(t.review_of,t.rework_of,t.parent_task_id,t.goal_id) = +m.id
      )
      SELECT t.* FROM members m JOIN tasks t ON t.id = m.id
      WHERE t.id <> ? AND (? IS NULL OR (t.created_at,t.rowid) <
        (SELECT created_at,rowid FROM tasks WHERE id = ? AND id IN (SELECT id FROM members)))
      ORDER BY t.created_at DESC,t.rowid DESC LIMIT ?
    `,
    ).all(
      root.roomId,
      root.id,
      root.roomId,
      root.id,
      before ?? null,
      before ?? null,
      limit + 1,
    );
    const tasks = rows.slice(0, limit).map((row) => this.mapTaskRow(row));
    const cursor = rows.length > limit ? tasks.at(-1)?.id : undefined;
    return { tasks: [root, ...tasks.reverse()], before: cursor };
  }

  /** A queued reply must never see instructions submitted later, even within the same millisecond. */
  previousGoalTurns(task: TaskRecord): TaskRecord[] {
    if (!task.goalId) return [];
    return this.stmt(
      `
      SELECT * FROM tasks WHERE room_id = ? AND goal_id = ?
        AND rowid < (SELECT rowid FROM tasks WHERE id = ?)
      ORDER BY rowid DESC LIMIT 3
    `,
    )
      .all(task.roomId, task.goalId, task.id)
      .map((row) => this.mapTaskRow(row))
      .reverse();
  }

  listRoomTasks(roomId: string, limit = 50, agentId?: string): TaskRecord[] {
    const rows = (
      agentId
        ? this.stmt(
            'SELECT * FROM tasks WHERE room_id = ? AND agent_id = ? ORDER BY created_at DESC LIMIT ?',
          ).all(roomId, agentId, limit)
        : this.stmt(
            'SELECT * FROM tasks WHERE room_id = ? ORDER BY created_at DESC LIMIT ?',
          ).all(roomId, limit)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  listChildTasks(roomId: string, parentTaskId: string): TaskRecord[] {
    const rows = this.stmt(
      'SELECT * FROM tasks WHERE room_id = ? AND parent_task_id = ? ORDER BY created_at ASC',
    ).all(roomId, parentTaskId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  listActiveTasks(): TaskRecord[] {
    const rows = this.stmt(
      `SELECT * FROM tasks WHERE status IN ('queued', 'running', 'waiting_approval')`,
    ).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  // -------------------- Pass-Through Agent Sessions --------------------

  getAgentSession(
    roomId: string,
    agentId: string,
  ): AgentSessionRecord | undefined {
    const row = this.stmt(
      'SELECT * FROM agent_sessions WHERE room_id = ? AND agent_id = ?',
    ).get(roomId, agentId) as Record<string, unknown> | undefined;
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
    ).run(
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
    this.stmt(
      'DELETE FROM agent_sessions WHERE room_id = ? AND agent_id = ?',
    ).run(roomId, agentId);
  }

  clearAgentSessionWorktree(roomId: string, agentId: string): void {
    this.db
      .prepare(
        `UPDATE agent_sessions
         SET worktree_path = NULL, worktree_branch = NULL, updated_at = ?
         WHERE room_id = ? AND agent_id = ?`,
      )
      .run(new Date().toISOString(), roomId, agentId);
  }

  // -------------------- Approvals (Mandate / ask_user) --------------------

  createApproval(req: ApprovalRequest): ApprovalRequest {
    this.stmt(
      `INSERT INTO approvals (
          id, room_id, agent_id, agent_name, task_id,
          question, status, response_text, created_at, resolved_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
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
      req.expiresAt ?? null,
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
    const row = this.stmt('SELECT * FROM approvals WHERE id = ?').get(
      approvalId,
    ) as Record<string, unknown> | undefined;
    return row ? this.mapApprovalRow(row) : undefined;
  }

  cancelPendingApprovalsForTask(
    taskId: string,
    reason: string,
  ): ApprovalRequest[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM approvals WHERE task_id = ? AND status = 'pending'`,
      )
      .all(taskId) as Array<{ id: string }>;
    const closed: ApprovalRequest[] = [];
    for (const r of rows) {
      const updated = this.resolveApproval(r.id, 'rejected', reason);
      if (updated) closed.push(updated);
    }
    return closed;
  }

  listRoomApprovals(roomId: string, onlyPending = false): ApprovalRequest[] {
    const sql = onlyPending
      ? `SELECT * FROM approvals WHERE room_id = ? AND status = 'pending' ORDER BY created_at DESC`
      : `SELECT * FROM approvals WHERE room_id = ? ORDER BY created_at DESC LIMIT 30`;
    const rows = this.stmt(sql).all(roomId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapApprovalRow(r));
  }

  /** An aborted wait resolves with the record as it stands, so a shutdown leaves no timer behind. */
  waitForApproval(
    approvalId: string,
    timeoutMs = 180_000,
    signal?: AbortSignal,
  ): Promise<ApprovalRequest | undefined> {
    const current = this.getApproval(approvalId);
    if (!current || current.status !== 'pending' || signal?.aborted) {
      return Promise.resolve(current);
    }
    return new Promise((resolvePromise) => {
      const eventName = `resolved:${approvalId}`;
      const onResolved = (updated: ApprovalRequest) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolvePromise(updated);
      };
      const onAbort = () => {
        clearTimeout(timer);
        this.approvalEvents.off(eventName, onResolved);
        resolvePromise(current);
      };
      const timer = setTimeout(() => {
        this.approvalEvents.off(eventName, onResolved);
        signal?.removeEventListener('abort', onAbort);
        resolvePromise(this.getApproval(approvalId));
      }, timeoutMs);
      this.approvalEvents.once(eventName, onResolved);
      signal?.addEventListener('abort', onAbort, { once: true });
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
      ...(task.handoff?.expectedFiles?.length
        ? [`expected_files: ${task.handoff.expectedFiles.join(', ')}`]
        : []),
      ...(task.handoff?.verifyCommand
        ? [`verify_command: ${task.handoff.verifyCommand}`]
        : []),
      ...(task.handoff?.handoffNotes
        ? [
            `handoff_notes: ${task.handoff.handoffNotes.replace(/\s+/g, ' ').slice(0, 400)}`,
          ]
        : []),
      ...(task.dependsOn?.length
        ? [`depends_on: ${task.dependsOn.join(', ')}`]
        : []),
      ...(task.integratedFrom?.length
        ? [`integrated_from: ${task.integratedFrom.join(', ')}`]
        : []),
      ...(task.worktreeBranch
        ? [`worktree_branch: ${task.worktreeBranch}`]
        : []),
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
    const partial: Record<'stdout' | 'stderr', string> = {
      stdout: '',
      stderr: '',
    };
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
    const combined = extractFinalMessage(rawOutput);

    // Strip large fenced code blocks from inline card preview; full code stays in spill log
    const concise = combined
      .replace(
        /```[\s\S]*?```/g,
        '[完整代码已生成，点击「查看日志」或查看工作区文件]',
      )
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
    const offset = Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : 0;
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
            formatted.length > 2000
              ? `${formatted.slice(0, 2000)}…`
              : formatted,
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
   * from `.agent-office/runs/<taskId>.log`.
   *
   * Spill logs are append-only, so parse progress is cached per log file and each call only
   * reads the bytes appended since the previous call. Detail views poll running tasks every
   * few seconds; without the cache every poll re-parsed the whole (potentially multi-MB) log.
   * A bytes-after-last-newline tail is parsed into a throwaway copy so a write observed
   * mid-line is never committed to the cache.
   */
  /** Resolves clickable parent / upstream / children / review / rework lineage directly from SQLite. */
  buildTaskLineage(task: TaskRecord): TaskHandoffLineage {
    const sameRoom = (id?: string): TaskRecord | undefined => {
      if (!id) return undefined;
      const found = this.getTask(id);
      return found && found.roomId === task.roomId ? found : undefined;
    };

    const parent =
      !task.reviewOf && !task.reworkOf
        ? sameRoom(task.parentTaskId)
        : undefined;
    const upstream = task.dependsOn?.length
      ? this.getTasksByIds(task.dependsOn).filter(
          (dep) => dep.roomId === task.roomId,
        )
      : [];
    const children = this.listChildTasks(task.roomId, task.id).filter(
      (child) =>
        child.routeMode === 'delegated' && !child.reviewOf && !child.reworkOf,
    );
    const reviewOf = sameRoom(task.reviewOf);
    const reworkOf = sameRoom(task.reworkOf);

    const reviewRows = this.stmt(
      'SELECT * FROM tasks WHERE room_id = ? AND review_of = ? ORDER BY created_at ASC',
    ).all(task.roomId, task.id) as Array<Record<string, unknown>>;
    const reviews = reviewRows.map((row) => this.mapTaskRow(row));
    if (
      task.review?.reviewTaskId &&
      !reviews.some((r) => r.id === task.review?.reviewTaskId)
    ) {
      const linked = sameRoom(task.review.reviewTaskId);
      if (linked) reviews.push(linked);
    }

    const reworkRow = this.stmt(
      'SELECT * FROM tasks WHERE room_id = ? AND rework_of = ? ORDER BY created_at DESC LIMIT 1',
    ).get(task.roomId, task.id) as Record<string, unknown> | undefined;
    const rework =
      (reworkRow ? this.mapTaskRow(reworkRow) : undefined) ??
      sameRoom(task.review?.reworkTaskId);

    return {
      ...(parent ? { parent: toLineageNode(parent) } : {}),
      upstream: upstream.map(toLineageNode),
      children: children.map(toLineageNode),
      ...(reviewOf ? { reviewOf: toLineageNode(reviewOf) } : {}),
      ...(reworkOf ? { reworkOf: toLineageNode(reworkOf) } : {}),
      reviews: reviews.map(toLineageNode),
      ...(rework ? { rework: toLineageNode(rework) } : {}),
    };
  }

  async extractTaskDetail(task: TaskRecord): Promise<TaskDetailResponse> {
    const lineage = this.buildTaskLineage(task);
    const fallbackDetail = (): TaskDetailResponse => {
      const fullResponse = task.summary || task.error || '(暂无详细输出记录)';
      const deliveryReport = parseDeliveryReport(task.report ?? fullResponse);
      return {
        task,
        fullResponse,
        messages: task.summary ? [task.summary] : [],
        steps: [],
        ...(deliveryReport ? { deliveryReport } : {}),
        lineage,
      };
    };
    if (!task.logPath || !existsSync(task.logPath)) return fallbackDetail();

    let size: number;
    try {
      size = (await stat(task.logPath)).size;
    } catch {
      return fallbackDetail();
    }

    const cacheKey = `${task.id}\u0000${task.logPath}`;
    let state = this.taskDetailCache.get(cacheKey);
    if (!state || size < state.offset) {
      state = {
        offset: 0,
        inStreamSection: false,
        messages: [],
        plainOutLines: [],
        steps: new Map(),
      };
    }
    this.taskDetailCache.delete(cacheKey);
    this.taskDetailCache.set(cacheKey, state);
    while (
      this.taskDetailCache.size > StateStoreService.TASK_DETAIL_CACHE_LIMIT
    ) {
      const oldest = this.taskDetailCache.keys().next().value;
      if (oldest === undefined) break;
      this.taskDetailCache.delete(oldest);
    }

    let tail = '';
    if (size > state.offset) {
      const handle = await open(task.logPath, 'r');
      try {
        let pos = state.offset;
        let carry = Buffer.alloc(0);
        while (pos < size) {
          const length = Math.min(1024 * 1024, size - pos);
          const chunk = Buffer.allocUnsafe(length);
          const { bytesRead } = await handle.read(chunk, 0, length, pos);
          if (bytesRead <= 0) break;
          pos += bytesRead;
          const data = carry.length
            ? Buffer.concat([carry, chunk.subarray(0, bytesRead)])
            : chunk.subarray(0, bytesRead);
          // 0x0A never occurs inside a UTF-8 multi-byte sequence, so splitting here is safe.
          const newline = data.lastIndexOf(0x0a);
          if (newline === -1) {
            carry = data;
            continue;
          }
          this.consumeTaskDetailLines(
            state,
            task.provider,
            data.subarray(0, newline).toString('utf-8'),
          );
          carry = Buffer.from(data.subarray(newline + 1));
          state.offset = pos - carry.length;
        }
        tail = carry.toString('utf-8');
      } finally {
        await handle.close();
      }
    }

    let view = state;
    if (tail.trim()) {
      view = {
        ...state,
        messages: [...state.messages],
        plainOutLines: [...state.plainOutLines],
        steps: new Map(state.steps),
        usage: state.usage ? { ...state.usage } : undefined,
      };
      this.consumeTaskDetailLines(view, task.provider, tail);
    }

    const latestMessage =
      view.messages.length > 0
        ? view.messages[view.messages.length - 1]
        : view.plainOutLines.length > 0
          ? stripReflectionComments(view.plainOutLines.join('\n'))
          : task.summary || task.error || '(暂无输出内容)';
    const protocol =
      task.collaboration?.mode === 'swarm' && task.collaboration.step;
    const fullResponse = protocol
      ? swarmText(latestMessage) || task.summary || '暂无输出内容'
      : latestMessage;

    const deliveryReport = parseDeliveryReport(task.report ?? fullResponse);

    return {
      task,
      fullResponse,
      messages: protocol
        ? view.messages.map(swarmText).filter(Boolean)
        : [...view.messages],
      steps: Array.from(view.steps.values()),
      usage: view.usage ? { ...view.usage } : undefined,
      ...(deliveryReport ? { deliveryReport } : {}),
      lineage,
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

  private consumeTaskDetailLines(
    state: TaskDetailParseState,
    provider: TaskRecord['provider'],
    text: string,
  ): void {
    for (const line of text.split('\n')) {
      this.consumeTaskDetailLine(
        state,
        provider,
        line.endsWith('\r') ? line.slice(0, -1) : line,
      );
    }
  }

  private consumeTaskDetailLine(
    state: TaskDetailParseState,
    provider: TaskRecord['provider'],
    rawLine: string,
  ): void {
    const stepMap = state.steps;
    if (!state.inStreamSection) {
      if (rawLine.trim() === '--- STREAM ---') {
        state.inStreamSection = true;
      }
      return;
    }
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('[stderr]') || isRuntimeLogLine(trimmed))
      return;

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        const evType = String(obj.type ?? '');
        if (evType === 'error' || evType === 'turn.failed') return;
        if (
          provider === 'claude' &&
          (evType === 'assistant' || evType === 'user')
        ) {
          const message = obj.message as { content?: unknown } | undefined;
          if (Array.isArray(message?.content))
            for (const part of message.content) {
              if (!part || typeof part !== 'object') continue;
              if (part.type === 'tool_use' && typeof part.id === 'string') {
                const id = 'claude-' + part.id;
                const shell = part.name === 'Bash';
                stepMap.set(id, {
                  id,
                  kind: shell ? 'command' : 'mcp',
                  title: String(
                    (shell && part.input?.command) || part.name || 'tool',
                  ).slice(0, 500),
                  status: 'running',
                });
              } else if (
                part.type === 'tool_result' &&
                typeof part.tool_use_id === 'string'
              ) {
                const step = stepMap.get('claude-' + part.tool_use_id);
                if (step) step.status = part.is_error ? 'failed' : 'done';
              }
            }
          return;
        }
        if (
          provider === 'claude' &&
          (evType !== 'result' ||
            obj.subtype !== 'success' ||
            obj.is_error ||
            obj.parent_tool_use_id)
        )
          return;

        if (
          provider === 'factory' &&
          (evType === 'tool_call' || evType === 'tool_result')
        ) {
          const id = `factory-${String(obj.id ?? stepMap.size + 1)}`;
          const previous = stepMap.get(id);
          const name = String(obj.toolName ?? obj.toolId ?? 'tool');
          const parameters = obj.parameters as
            Record<string, unknown> | undefined;
          const isCommand = /^execute$/i.test(name);
          stepMap.set(id, {
            id,
            kind: previous?.kind ?? (isCommand ? 'command' : 'mcp'),
            title:
              previous?.title ??
              (isCommand && typeof parameters?.command === 'string'
                ? parameters.command
                : name),
            status:
              evType === 'tool_call'
                ? 'running'
                : obj.isError === true
                  ? 'failed'
                  : 'done',
          });
          return;
        }

        if (
          evType === 'turn.completed' &&
          obj.usage &&
          typeof obj.usage === 'object'
        ) {
          const u = obj.usage as Record<string, unknown>;
          state.usage = {
            inputTokens:
              typeof u.input_tokens === 'number' ? u.input_tokens : undefined,
            cachedInputTokens:
              typeof u.cached_input_tokens === 'number'
                ? u.cached_input_tokens
                : undefined,
            outputTokens:
              typeof u.output_tokens === 'number' ? u.output_tokens : undefined,
          };
          return;
        }

        const item = obj.item as Record<string, unknown> | undefined;
        if (item && typeof item === 'object') {
          const itemId = String(item.id ?? `step-${stepMap.size + 1}`);
          const itemType = String(item.type ?? '');

          if (itemType === 'agent_message' && typeof item.text === 'string') {
            if (evType === 'item.completed' || !evType.startsWith('item.')) {
              const cleanMsg = stripReflectionComments(item.text);
              if (cleanMsg) state.messages.push(cleanMsg);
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
          return;
        }

        // Factory's completion carries the full report, beyond the inline summary limit.
        if (
          (evType === 'completion' ||
            (provider === 'claude' && evType === 'result')) &&
          obj.usage &&
          typeof obj.usage === 'object'
        ) {
          const u = obj.usage as Record<string, unknown>;
          state.usage = {
            inputTokens:
              typeof u.input_tokens === 'number' ? u.input_tokens : undefined,
            cachedInputTokens:
              typeof u.cache_read_input_tokens === 'number'
                ? u.cache_read_input_tokens
                : undefined,
            outputTokens:
              typeof u.output_tokens === 'number' ? u.output_tokens : undefined,
          };
        }
        // Antigravity (`agy --output-format stream-json`) structured events: step_update & result
        if (
          obj.event === 'result' &&
          obj.result &&
          typeof obj.result === 'object'
        ) {
          const agyRes = obj.result as Record<string, unknown>;
          if (typeof agyRes.response === 'string') {
            const cleanMsg = stripReflectionComments(agyRes.response);
            if (cleanMsg) state.messages.push(cleanMsg);
          }
          if (agyRes.usage && typeof agyRes.usage === 'object') {
            const u = agyRes.usage as Record<string, unknown>;
            state.usage = {
              inputTokens:
                typeof u.input_tokens === 'number' ? u.input_tokens : undefined,
              cachedInputTokens:
                typeof u.cache_read_tokens === 'number'
                  ? u.cache_read_tokens
                  : undefined,
              outputTokens:
                typeof u.output_tokens === 'number'
                  ? u.output_tokens
                  : undefined,
            };
          }
          return;
        }
        if (
          obj.event === 'step_update' &&
          obj.step_update &&
          typeof obj.step_update === 'object'
        ) {
          const su = obj.step_update as Record<string, unknown>;
          if (su.step_type === 'tool') {
            const stepId = `agy-${String(su.step_index ?? stepMap.size + 1)}`;
            const toolName = String(su.tool_name ?? 'tool');
            const info =
              su.tool_info && typeof su.tool_info === 'object'
                ? (su.tool_info as Record<string, unknown>)
                : undefined;
            const params =
              info?.parameters && typeof info.parameters === 'object'
                ? (info.parameters as Record<string, unknown>)
                : undefined;
            const isCmd = toolName === 'run_command';
            const argHint =
              (typeof params?.CommandLine === 'string' &&
                params.CommandLine.slice(0, 120)) ||
              (typeof params?.Path === 'string' && params.Path) ||
              '';
            stepMap.set(stepId, {
              id: stepId,
              kind: isCmd ? 'command' : 'mcp',
              title: argHint ? `${toolName}: ${argHint}` : toolName,
              status: su.state === 'DONE' ? 'done' : 'running',
            });
          }
          return;
        }
        if (obj.event === 'init') return;

        // Antigravity / Factory / generic stream-json message fallback
        const directText =
          (typeof obj.finalText === 'string' && obj.finalText) ||
          (typeof obj.result === 'string' && obj.result) ||
          (typeof obj.text === 'string' && obj.text) ||
          (typeof obj.content === 'string' && obj.content) ||
          (typeof obj.message === 'string' && obj.message);
        if (directText) {
          const cleanMsg = stripReflectionComments(directText);
          if (cleanMsg) state.messages.push(cleanMsg);
        } else if (evType.includes('tool')) {
          const id = `${provider}-tool-${stepMap.size + 1}`;
          stepMap.set(id, {
            id,
            kind: 'mcp',
            title: String(obj.toolName ?? obj.name ?? '调用工具'),
            status: 'done',
          });
        }
        return;
      } catch {
        // Non-JSON line
      }
    }

    if (state.plainOutLines.length < 400) {
      state.plainOutLines.push(rawLine);
    }
  }

  private mapTaskRow(row: Record<string, unknown>): TaskRecord {
    return {
      id: String(row.id),
      roomId: String(row.room_id),
      agentId: String(row.agent_id),
      agentName: String(row.agent_name),
      provider: row.provider as TaskRecord['provider'],
      model: row.model ? String(row.model) : undefined,
      reasoningEffort: row.reasoning_effort
        ? (String(row.reasoning_effort) as TaskRecord['reasoningEffort'])
        : undefined,
      reviewOf: row.review_of ? String(row.review_of) : undefined,
      reworkOf: row.rework_of ? String(row.rework_of) : undefined,
      review: row.review_json ? JSON.parse(String(row.review_json)) : undefined,
      routeMode: row.route_mode as TaskRecord['routeMode'],
      parentTaskId: row.parent_task_id ? String(row.parent_task_id) : undefined,
      goalId: row.goal_id ? String(row.goal_id) : undefined,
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
      dependsOn: parseIdList(row.depends_on),
      report: row.report ? String(row.report) : undefined,
      handoff: parseJsonSafe<TaskHandoffMetadata>(row.handoff_json),
      collaboration: parseJsonSafe<NonNullable<TaskRecord['collaboration']>>(
        row.collaboration_json,
      ),
      changedFiles: parseJsonSafe<WorktreeDiffFile[]>(row.changed_files_json),
      integratedFrom: parseIdList(row.integrated_from_json),
      peer: parseJsonSafe<NonNullable<TaskRecord['peer']>>(row.peer_json),
      engineFailure: parseJsonSafe<NonNullable<TaskRecord['engineFailure']>>(
        row.engine_failure_json,
      ),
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
      expiresAt: row.expires_at ? String(row.expires_at) : undefined,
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

/** Only inputs not already on TaskRecord. The signature binds them to the original execution profile. */
export type SavedDispatch = Pick<
  DispatchTaskRequest,
  'isolateWorktree' | 'autoWakeLead' | 'collaboration' | 'newGoal'
> & { signature: string };
