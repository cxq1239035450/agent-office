import type { WorkflowRun } from '@agent-office/shared';
import { DatabaseSync } from 'node:sqlite';
import type { WorkflowInput, WorkflowOutcome } from './office-workflow';

const projection = `id, room_id AS roomId, prompt, status,
  worker_id AS workerId, target_name AS targetName, created_at AS createdAt,
  updated_at AS updatedAt, task_id AS taskId, summary, error`;

/** Room-scoped history and an atomic dispatch claim. The built-in executor persists approval inputs. */
export class WorkflowIndex {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS office_workflow_inputs (id TEXT PRIMARY KEY, input_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS office_workflow_runs (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        worker_id TEXT,
        target_name TEXT,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        task_id TEXT,
        summary TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_office_workflows_room
        ON office_workflow_runs(room_id, created_at DESC);
    `);
    const columns = new Set(this.db.prepare('PRAGMA table_info(office_workflow_runs)').all().map(row => row.name));
    if (!columns.has('worker_id')) this.db.exec('ALTER TABLE office_workflow_runs ADD COLUMN worker_id TEXT');
    if (!columns.has('target_name')) this.db.exec('ALTER TABLE office_workflow_runs ADD COLUMN target_name TEXT');
  }

  saveInput(id: string, input: WorkflowInput): void { this.db.prepare('INSERT INTO office_workflow_inputs VALUES (?, ?)').run(id, JSON.stringify(input)); }
  getInput(id: string): WorkflowInput | undefined { const row = this.db.prepare('SELECT input_json FROM office_workflow_inputs WHERE id = ?').get(id); return row ? JSON.parse(String(row.input_json)) : undefined; }
  close(): void { this.db.close(); }

  create(id: string, roomId: string, prompt: string, targetName: string, workerId?: string): WorkflowRun {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO office_workflow_runs
      (id, room_id, prompt, worker_id, target_name, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`)
      .run(id, roomId, prompt, workerId ?? null, targetName, now, now);
    return { id, roomId, prompt, workerId, targetName, status: 'running', createdAt: now, updatedAt: now };
  }

  get(roomId: string, id: string): WorkflowRun | undefined {
    const row = this.db.prepare(`SELECT ${projection} FROM office_workflow_runs
      WHERE room_id = ? AND id = ?`).get(roomId, id);
    return row && this.map(row);
  }

  list(roomId: string): WorkflowRun[] {
    return this.db.prepare(`SELECT ${projection} FROM office_workflow_runs
      WHERE room_id = ? ORDER BY created_at DESC, rowid DESC`).all(roomId).map(row => this.map(row));
  }

  claimResume(roomId: string, id: string): boolean {
    return !!this.db.prepare(`UPDATE office_workflow_runs SET status = 'running', updated_at = ?
      WHERE room_id = ? AND id = ? AND status = 'suspended' AND task_id IS NULL`)
      .run(new Date().toISOString(), roomId, id).changes;
  }

  claimTask(roomId: string, id: string): boolean {
    return !!this.db.prepare(`UPDATE office_workflow_runs SET task_id = id, updated_at = ?
      WHERE room_id = ? AND id = ? AND status = 'running' AND task_id IS NULL`)
      .run(new Date().toISOString(), roomId, id).changes;
  }

  settle(roomId: string, id: string, outcome: WorkflowOutcome | { status: 'suspended' }): void {
    this.db.prepare(`UPDATE office_workflow_runs SET status = ?, updated_at = ?, summary = ?, error = ?
      WHERE room_id = ? AND id = ? AND status = 'running'`).run(
      outcome.status, new Date().toISOString(),
      'summary' in outcome ? outcome.summary ?? null : null,
      'error' in outcome ? outcome.error ?? null : null,
      roomId, id,
    );
  }

  private map(row: Record<string, unknown>): WorkflowRun {
    return {
      id: String(row.id), roomId: String(row.roomId), prompt: String(row.prompt),
      createdAt: String(row.createdAt), updatedAt: String(row.updatedAt),
      status: row.status as WorkflowRun['status'],
      workerId: typeof row.workerId === 'string' ? row.workerId : undefined,
      targetName: typeof row.targetName === 'string' ? row.targetName : undefined,
      taskId: typeof row.taskId === 'string' ? row.taskId : undefined,
      summary: typeof row.summary === 'string' ? row.summary : undefined,
      error: typeof row.error === 'string' ? row.error : undefined,
    };
  }
}
