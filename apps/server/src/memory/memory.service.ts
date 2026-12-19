import { Injectable } from '@nestjs/common';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type {
  AgentMemorySnapshot,
  AgentProfile,
  LessonEntry,
  RoomConfig,
} from '@agent-office/shared';
import { atomicWriteFile, withFileLock } from '../common/fs-safety';
import { LEAD_REVIEW_PROTOCOL } from '../common/orchestrator-tools';

const MAX_MEMORY_FILE_CHARS = 6500;
const MAX_PLAYBOOK_FILE_CHARS = 4500;
/** Backwards read step for `lessons.jsonl`; one step usually covers far more than 100 entries. */
const LESSON_TAIL_CHUNK_BYTES = 64 * 1024;
/** Upper bound on bytes scanned per agent, so a rare keyword cannot force a full read of a huge log. */
const MAX_LESSON_SCAN_BYTES = 8 * 1024 * 1024;

export interface RoomMemorySeed {
  sharedMemory?: string;
  playbooks?: Record<string, string>;
  memories?: Record<string, string>;
  overwrite?: boolean;
}

/**
 * Manages folder-stored, human-readable Markdown long-term memory and self-evolving SOPs:
 * - Workspace shared memory: `<room.folderPath>/.agent-office/memory/shared.md`
 * - Per-agent memory & SOP:  `<room.folderPath>/.agent-office/agents/<agentId>/{memory.md,playbook.md,lessons.jsonl}`
 *
 * Invariant: Even when a worker executes inside an isolated `.agent-office/worktrees/*` directory,
 * all memory reads and writes target the canonical main `room.folderPath` under `withFileLock` +
 * `atomicWriteFile`, ensuring zero lost updates and zero memory loss upon worktree cleanup.
 *
 * Initialization is memoized per (room id, folder): after the first full pass only agents not seen
 * before are initialized, plus a single `shared.md` existence check. Writes re-run initialization
 * when their target file has disappeared (e.g. the user deleted `.agent-office/agents/<id>`).
 */
@Injectable()
export class MemoryService {
  private readonly initializedRooms = new Map<
    string,
    { previewUrl?: string; agentIds: Set<string> }
  >();

  private roomCacheKey(room: Pick<RoomConfig, 'id' | 'folderPath'>): string {
    const abs = resolve(room.folderPath);
    return `${room.id}|${process.platform === 'win32' ? abs.toLowerCase() : abs}`;
  }

  /** Forgets memoized initialization so the next call re-checks every memory file of the room. */
  invalidateRoomMemoryCache(room: Pick<RoomConfig, 'id' | 'folderPath'>): void {
    this.initializedRooms.delete(this.roomCacheKey(room));
  }

  getSharedMemoryPath(folderPath: string): string {
    return join(resolve(folderPath), '.agent-office', 'memory', 'shared.md');
  }

  getAgentFolder(folderPath: string, agentId: string): string {
    const safeId = agentId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'agent';
    return join(resolve(folderPath), '.agent-office', 'agents', safeId);
  }

  getAgentPaths(folderPath: string, agentId: string) {
    const agentFolder = this.getAgentFolder(folderPath, agentId);
    return {
      agentFolder,
      sharedMemoryPath: this.getSharedMemoryPath(folderPath),
      playbookPath: join(agentFolder, 'playbook.md'),
      memoryPath: join(agentFolder, 'memory.md'),
      lessonsPath: join(agentFolder, 'lessons.jsonl'),
    };
  }

  private buildDefaultSharedMemory(room: RoomConfig): string {
    return [
      `# ${room.name} · 工作室公共长期记忆`,
      '',
      '## 基础环境与入口',
      `- 本地项目目录: \`${room.folderPath}\``,
      ...(room.previewUrl ? [`- 在线预览地址: ${room.previewUrl}`] : []),
      ...(room.description ? [`- 工作室定位: ${room.description}`] : []),
      '',
      '## 核心架构与关键路径',
      '- （待团队在执行任务过程中探明关键目录、路由与配置入口后自动补充）',
      '',
      '## 全局协作与安全红线',
      '- 严禁覆盖或泄露 `.env` 敏感凭证，禁止破坏性清空数据库卷或生产上传素材。',
      '- 修改代码或文案前先核对现有实现，保持风格、多语言键值与类型检查一致。',
      '',
    ].join('\n');
  }

  private buildDefaultPlaybook(agent: AgentProfile): string {
    const roleHint =
      agent.roleType === 'lead'
        ? [
            '- 并行拆分互不冲突的任务，派单时明确填写 `mandate`（允许改动的目录、验收标准、禁止触碰项）。',
            '- 用 `wait_for_tasks` 收齐回执，核对改动的独立复查结论和证据，再汇总验收情况。将已验证的跨岗位经验写入 `shared` 记忆。',
          ]
        : [
            '- 动手前先阅读个人长期记忆与已挂载的 `SKILL.md` 规范，避免重复全仓盲搜。',
            '- 修改完成后执行最小化必要的语法/类型/页面核验，确保改动闭环可用。',
          ];

    return [
      `# ${agent.name}（${agent.title}）· 执行流程 SOP`,
      '',
      '## 岗位职责基准',
      agent.instructions || `负责 ${agent.title} 相关专业任务。`,
      '',
      '## 标准作业准则',
      ...roleHint,
      '',
      '## 自我进化执行准则 (Self-Evolved SOP)',
      '- 当执行过程中发现更高效的验证命令、框架潜规则或易错步骤时，立即补充到本区块。',
      '',
    ].join('\n');
  }

  private buildDefaultAgentMemory(agent: AgentProfile): string {
    return [
      `# ${agent.name}（${agent.title}）· 个人长期记忆`,
      '',
      '## 已掌握的项目事实与基线',
      '- （随任务执行持续积累专属领域的目录定位、接口契约与评估基线）',
      '',
      '## 避坑与用户偏好铁律',
      '- （记录历史报错根因、人工审批反馈与偏好约束，避免同类问题重复发生）',
      '',
    ].join('\n');
  }

  /**
   * Creates missing shared/agent memory files (or overwrites them from `seed`). Seeded calls always
   * run in full; unseeded calls are memoized (see class comment).
   */
  async ensureRoomMemoryInitialized(
    room: RoomConfig,
    seed?: RoomMemorySeed,
  ): Promise<void> {
    const cacheKey = this.roomCacheKey(room);
    const sharedPath = this.getSharedMemoryPath(room.folderPath);
    const cached = seed ? undefined : this.initializedRooms.get(cacheKey);
    if (
      cached &&
      cached.previewUrl === room.previewUrl &&
      existsSync(sharedPath)
    ) {
      for (const agent of room.agents) {
        if (cached.agentIds.has(agent.id)) continue;
        await this.ensureAgentMemoryInitialized(room, agent);
        cached.agentIds.add(agent.id);
      }
      return;
    }

    await mkdir(dirname(sharedPath), { recursive: true });

    await withFileLock(sharedPath, async () => {
      if (seed?.overwrite || !existsSync(sharedPath)) {
        await atomicWriteFile(
          sharedPath,
          seed?.sharedMemory ?? this.buildDefaultSharedMemory(room),
        );
      } else if (room.previewUrl) {
        const current = await this.readTextSafe(sharedPath);
        if (current && !current.includes(room.previewUrl)) {
          const updated = current.replace(
            /(- 本地项目目录:[^\n]*)/,
            `$1\n- 在线预览地址: ${room.previewUrl}`,
          );
          if (updated !== current) {
            await atomicWriteFile(sharedPath, updated);
          }
        }
      }
    });

    for (const agent of room.agents) {
      await this.ensureAgentMemoryInitialized(room, agent, seed);
    }
    this.initializedRooms.set(cacheKey, {
      previewUrl: room.previewUrl,
      agentIds: new Set(room.agents.map((a) => a.id)),
    });
  }

  /** Re-initializes the room when a file about to be read-modify-written no longer exists. */
  private async ensureFileBeforeWrite(
    room: RoomConfig,
    filePath: string,
  ): Promise<void> {
    if (existsSync(filePath)) return;
    this.invalidateRoomMemoryCache(room);
    await this.ensureRoomMemoryInitialized(room);
  }

  async ensureAgentMemoryInitialized(
    room: RoomConfig,
    agent: AgentProfile,
    seed?: RoomMemorySeed,
  ): Promise<void> {
    const paths = this.getAgentPaths(room.folderPath, agent.id);
    await mkdir(paths.agentFolder, { recursive: true });

    await withFileLock(paths.playbookPath, async () => {
      if (seed?.overwrite || !existsSync(paths.playbookPath)) {
        await atomicWriteFile(
          paths.playbookPath,
          seed?.playbooks?.[agent.id] ?? this.buildDefaultPlaybook(agent),
        );
      }
    });

    await withFileLock(paths.memoryPath, async () => {
      if (seed?.overwrite || !existsSync(paths.memoryPath)) {
        await atomicWriteFile(
          paths.memoryPath,
          seed?.memories?.[agent.id] ?? this.buildDefaultAgentMemory(agent),
        );
      }
    });

    await withFileLock(paths.lessonsPath, async () => {
      if (!existsSync(paths.lessonsPath)) {
        await atomicWriteFile(paths.lessonsPath, '');
      }
    });
  }

  private async readTextSafe(filePath: string): Promise<string> {
    try {
      return await readFile(filePath, 'utf-8');
    } catch {
      return '';
    }
  }

  async getAgentMemorySnapshot(
    room: RoomConfig,
    agentId: string,
    sessionInfo?: { sessionId?: string },
  ): Promise<AgentMemorySnapshot> {
    const agent = room.agents.find((a) => a.id === agentId);
    if (agent) {
      await this.ensureRoomMemoryInitialized(room);
    }
    const paths = this.getAgentPaths(room.folderPath, agentId);
    const [sharedMemory, playbook, memory, recentLessons] = await Promise.all([
      this.readTextSafe(paths.sharedMemoryPath),
      this.readTextSafe(paths.playbookPath),
      this.readTextSafe(paths.memoryPath),
      this.recallLessons(room, agentId, { limit: 25 }),
    ]);

    return {
      roomId: room.id,
      agentId,
      agentFolder: paths.agentFolder,
      sharedMemoryPath: paths.sharedMemoryPath,
      sharedMemory,
      playbookPath: paths.playbookPath,
      playbook,
      memoryPath: paths.memoryPath,
      memory,
      lessonsPath: paths.lessonsPath,
      recentLessons,
      hasActiveSession: Boolean(sessionInfo?.sessionId),
      sessionId: sessionInfo?.sessionId,
    };
  }

  async updateAgentMemoryFiles(
    room: RoomConfig,
    agentId: string,
    patch: {
      sharedMemory?: string;
      playbook?: string;
      memory?: string;
    },
    sessionInfo?: { sessionId?: string },
  ): Promise<AgentMemorySnapshot> {
    await this.ensureRoomMemoryInitialized(room);
    const paths = this.getAgentPaths(room.folderPath, agentId);
    await mkdir(paths.agentFolder, { recursive: true });
    await mkdir(dirname(paths.sharedMemoryPath), { recursive: true });

    if (patch.sharedMemory !== undefined) {
      await withFileLock(paths.sharedMemoryPath, () =>
        atomicWriteFile(paths.sharedMemoryPath, patch.sharedMemory!),
      );
    }
    if (patch.playbook !== undefined) {
      await withFileLock(paths.playbookPath, () =>
        atomicWriteFile(paths.playbookPath, patch.playbook!),
      );
    }
    if (patch.memory !== undefined) {
      await withFileLock(paths.memoryPath, () =>
        atomicWriteFile(paths.memoryPath, patch.memory!),
      );
    }

    return this.getAgentMemorySnapshot(room, agentId, sessionInfo);
  }

  private appendUnderSection(
    markdown: string,
    sectionHeading: string,
    bulletLine: string,
    maxChars: number,
  ): string {
    const normalizedBullet = bulletLine.trim().startsWith('- ')
      ? bulletLine.trim()
      : `- ${bulletLine.trim()}`;

    // Deduplicate identical bullet
    const plainCheck = normalizedBullet.replace(
      /^- \[\d{4}-\d{2}-\d{2}\]\s*/,
      '- ',
    );
    const existingLines = markdown.split(/\r?\n/);
    if (
      existingLines.some(
        (l) =>
          l.trim() === normalizedBullet ||
          l.trim().replace(/^- \[\d{4}-\d{2}-\d{2}\]\s*/, '- ') === plainCheck,
      )
    ) {
      return markdown;
    }

    const headingLine = sectionHeading.startsWith('## ')
      ? sectionHeading
      : `## ${sectionHeading}`;
    const idx = existingLines.findIndex(
      (l) => l.trim().toLowerCase() === headingLine.toLowerCase(),
    );

    let updatedLines: string[];
    if (idx === -1) {
      updatedLines = [
        ...existingLines.filter(
          (l, i) => !(i === existingLines.length - 1 && l === ''),
        ),
        '',
        headingLine,
        normalizedBullet,
        '',
      ];
    } else {
      // Remove placeholder bullet in that section if present
      let nextSectionIdx = existingLines.findIndex(
        (l, i) => i > idx && l.startsWith('## '),
      );
      if (nextSectionIdx === -1) nextSectionIdx = existingLines.length;

      const sectionSlice = existingLines
        .slice(idx + 1, nextSectionIdx)
        .filter((l) => !l.trim().startsWith('- （'));

      // Insert right before next section (trimming trailing blank lines inside section)
      while (
        sectionSlice.length > 0 &&
        sectionSlice[sectionSlice.length - 1].trim() === ''
      ) {
        sectionSlice.pop();
      }
      sectionSlice.push(normalizedBullet, '');

      updatedLines = [
        ...existingLines.slice(0, idx + 1),
        ...sectionSlice,
        ...existingLines.slice(nextSectionIdx),
      ];
    }

    let joined = updatedLines.join('\n');
    if (joined.length > maxChars) {
      joined = this.compactMarkdownBullets(joined, maxChars);
    }
    return joined;
  }

  /**
   * Compacts older bullet lines in sections when a memory file grows beyond budget,
   * while keeping headings and the newest rules intact (full history remains in lessons.jsonl).
   */
  private compactMarkdownBullets(markdown: string, maxChars: number): string {
    const lines = markdown.split(/\r?\n/);
    const bulletIndices = lines
      .map((l, idx) => (l.trim().startsWith('- ') ? idx : -1))
      .filter((idx) => idx >= 0);

    // Drop oldest middle bullets (preserve first 3 foundational bullets in shared/playbook)
    let dropCursor = Math.min(3, Math.floor(bulletIndices.length / 4));
    while (
      lines.join('\n').length > maxChars &&
      dropCursor < bulletIndices.length - 4
    ) {
      const lineIdx = bulletIndices[dropCursor];
      lines[lineIdx] = '';
      dropCursor += 1;
    }
    return lines
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .concat('\n');
  }

  private async appendLesson(
    lessonsPath: string,
    entry: LessonEntry,
  ): Promise<void> {
    await withFileLock(lessonsPath, async () => {
      await mkdir(dirname(lessonsPath), { recursive: true });
      await appendFile(lessonsPath, `${JSON.stringify(entry)}\n`, 'utf-8');
    });
  }

  async recordMemory(
    room: RoomConfig,
    agentId: string,
    params: {
      scope: 'self' | 'shared';
      section?: string;
      content: string;
      taskId?: string;
      kind?: LessonEntry['kind'];
    },
  ): Promise<{ savedTo: string; entry: LessonEntry }> {
    // Agents often prefix their own date; the stored bullet already carries one.
    const clean = params.content
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/^(?:\[\d{4}-\d{2}-\d{2}\]\s*)+/, '');
    if (!clean) {
      throw new Error('Memory content cannot be empty');
    }
    await this.ensureRoomMemoryInitialized(room);
    const paths = this.getAgentPaths(room.folderPath, agentId);
    const dateTag = new Date().toISOString().slice(0, 10);
    const bullet = `- [${dateTag}] ${clean}`;
    await this.ensureFileBeforeWrite(
      room,
      params.scope === 'shared' ? paths.sharedMemoryPath : paths.memoryPath,
    );

    let targetPath: string;
    if (params.scope === 'shared') {
      targetPath = paths.sharedMemoryPath;
      const section = params.section?.trim() || '核心架构与关键路径';
      await withFileLock(targetPath, async () => {
        const current = await this.readTextSafe(targetPath);
        const next = this.appendUnderSection(
          current,
          section,
          bullet,
          MAX_MEMORY_FILE_CHARS,
        );
        await atomicWriteFile(targetPath, next);
      });
    } else {
      targetPath = paths.memoryPath;
      const section =
        params.section?.trim() ||
        (params.kind === 'pitfall' || params.kind === 'feedback'
          ? '避坑与用户偏好铁律'
          : '已掌握的项目事实与基线');
      await withFileLock(targetPath, async () => {
        const current = await this.readTextSafe(targetPath);
        const next = this.appendUnderSection(
          current,
          section,
          bullet,
          MAX_MEMORY_FILE_CHARS,
        );
        await atomicWriteFile(targetPath, next);
      });
    }

    const entry: LessonEntry = {
      timestamp: new Date().toISOString(),
      taskId: params.taskId,
      agentId,
      kind: params.kind ?? 'insight',
      summary: clean,
    };
    await this.appendLesson(paths.lessonsPath, entry);

    return { savedTo: targetPath, entry };
  }

  async evolvePlaybook(
    room: RoomConfig,
    agentId: string,
    params: {
      rule: string;
      reason?: string;
      taskId?: string;
    },
  ): Promise<{ savedTo: string; entry: LessonEntry }> {
    const cleanRule = params.rule.trim().replace(/\s+/g, ' ');
    if (!cleanRule) {
      throw new Error('Playbook rule cannot be empty');
    }
    await this.ensureRoomMemoryInitialized(room);
    const paths = this.getAgentPaths(room.folderPath, agentId);
    const formatted = params.reason?.trim()
      ? `- ${cleanRule}（原因：${params.reason.trim().replace(/\s+/g, ' ')}）`
      : `- ${cleanRule}`;
    await this.ensureFileBeforeWrite(room, paths.playbookPath);

    await withFileLock(paths.playbookPath, async () => {
      const current = await this.readTextSafe(paths.playbookPath);
      const next = this.appendUnderSection(
        current,
        '自我进化执行准则 (Self-Evolved SOP)',
        formatted,
        MAX_PLAYBOOK_FILE_CHARS,
      );
      await atomicWriteFile(paths.playbookPath, next);
    });

    const entry: LessonEntry = {
      timestamp: new Date().toISOString(),
      taskId: params.taskId,
      agentId,
      kind: 'playbook',
      summary: formatted.replace(/^- /, ''),
    };
    await this.appendLesson(paths.lessonsPath, entry);

    return { savedTo: paths.playbookPath, entry };
  }

  async recallLessons(
    room: RoomConfig,
    agentId: string,
    opts?: { keyword?: string; limit?: number; includeAllAgents?: boolean },
  ): Promise<LessonEntry[]> {
    const rawLimit = Number(opts?.limit ?? 20);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.floor(rawLimit), 1), 100)
      : 20;
    const keyword =
      typeof opts?.keyword === 'string'
        ? opts.keyword.trim().toLowerCase()
        : undefined;
    const targetIds = opts?.includeAllAgents
      ? room.agents.map((a) => a.id)
      : [agentId];

    const collected: LessonEntry[] = [];
    for (const id of targetIds) {
      const { lessonsPath } = this.getAgentPaths(room.folderPath, id);
      collected.push(
        ...(await this.readRecentLessons(lessonsPath, limit, keyword)),
      );
    }

    return collected
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, limit);
  }

  /**
   * Returns up to `limit` matching entries from the end of an append-only `lessons.jsonl`, newest
   * line first, reading the file backwards in chunks instead of loading it whole. Splitting on the
   * `\n` byte is safe for UTF-8, and the partial first line of each chunk is carried into the next
   * (earlier) chunk so only complete lines are parsed.
   */
  private async readRecentLessons(
    lessonsPath: string,
    limit: number,
    keyword?: string,
  ): Promise<LessonEntry[]> {
    let fh;
    try {
      fh = await open(lessonsPath, 'r');
    } catch {
      return [];
    }
    const found: LessonEntry[] = [];
    try {
      let position = (await fh.stat()).size;
      let carry = Buffer.alloc(0);
      let scanned = 0;
      while (
        position > 0 &&
        found.length < limit &&
        scanned < MAX_LESSON_SCAN_BYTES
      ) {
        const length = Math.min(LESSON_TAIL_CHUNK_BYTES, position);
        position -= length;
        const chunk = Buffer.alloc(length);
        const { bytesRead } = await fh.read(chunk, 0, length, position);
        scanned += bytesRead;
        const buffer = Buffer.concat([chunk.subarray(0, bytesRead), carry]);
        let start = 0;
        if (position > 0) {
          const firstNewline = buffer.indexOf(0x0a);
          if (firstNewline === -1) {
            carry = buffer;
            continue;
          }
          carry = buffer.subarray(0, firstNewline);
          start = firstNewline + 1;
        } else {
          carry = Buffer.alloc(0);
        }
        const lines = buffer.subarray(start).toString('utf-8').split('\n');
        for (let i = lines.length - 1; i >= 0 && found.length < limit; i -= 1) {
          const trimmed = lines[i].trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as LessonEntry;
            if (
              !keyword ||
              parsed.summary.toLowerCase().includes(keyword) ||
              parsed.kind.toLowerCase().includes(keyword)
            ) {
              found.push(parsed);
            }
          } catch {
            // Ignore malformed lines
          }
        }
      }
    } finally {
      await fh.close();
    }
    return found;
  }
  /**
   * Parses optional structured self-reflection tags from CLI output, persists them
   * to the agent's folder, and records negative lessons on task failure.
   */
  async extractAndPersistPostTaskReflection(
    room: RoomConfig,
    agent: AgentProfile,
    taskId: string,
    rawOutput: string,
    success: boolean,
    errorText?: string,
  ): Promise<{ cleanedOutput: string; notesAdded: number }> {
    let cleaned = rawOutput ?? '';
    let notesAdded = 0;

    const extractTag = (regex: RegExp): string[] => {
      const matches: string[] = [];
      cleaned = cleaned.replace(regex, (_full, inner: string) => {
        if (inner?.trim()) matches.push(inner.trim());
        return '';
      });
      return matches;
    };

    const selfNotes = extractTag(/<!--\s*MEMORY_NOTE:\s*([\s\S]*?)-->/gi);
    const sharedNotes = extractTag(/<!--\s*SHARED_MEMORY:\s*([\s\S]*?)-->/gi);
    const playbookRules = extractTag(/<!--\s*PLAYBOOK_RULE:\s*([\s\S]*?)-->/gi);

    for (const note of selfNotes) {
      await this.recordMemory(room, agent.id, {
        scope: 'self',
        content: note,
        taskId,
        kind: 'insight',
      });
      notesAdded += 1;
    }

    for (const note of sharedNotes) {
      await this.recordMemory(room, agent.id, {
        scope: 'shared',
        content: note,
        taskId,
        kind: 'insight',
      });
      notesAdded += 1;
    }

    for (const rule of playbookRules) {
      await this.evolvePlaybook(room, agent.id, {
        rule,
        taskId,
      });
      notesAdded += 1;
    }

    if (!success && errorText?.trim()) {
      const conciseErr = errorText.trim().split(/\r?\n/)[0].slice(0, 180);
      if (conciseErr && !conciseErr.includes('已手动停止任务')) {
        await this.recordMemory(room, agent.id, {
          scope: 'self',
          section: '避坑与用户偏好铁律',
          content: `任务异常记录：${conciseErr}（下次执行前先检查前置条件与环境状态）`,
          taskId,
          kind: 'pitfall',
        });
        notesAdded += 1;
      }
    }

    return {
      cleanedOutput: cleaned.trim(),
      notesAdded,
    };
  }

  async recordApprovalFeedback(
    room: RoomConfig,
    agentId: string,
    decision: 'approved' | 'rejected',
    question: string,
    responseText?: string,
    taskId?: string,
  ): Promise<void> {
    if (decision === 'rejected' || responseText?.trim()) {
      const shortQ = question.replace(/\s+/g, ' ').slice(0, 80);
      const note =
        decision === 'rejected'
          ? `人工驳回操作「${shortQ}」${responseText?.trim() ? `，用户要求：${responseText.trim()}` : '，后续未经明确授权禁止执行同类动作'}`
          : `人工批准批注（针对「${shortQ}」）：${responseText!.trim()}`;
      await this.recordMemory(room, agentId, {
        scope: 'self',
        section: '避坑与用户偏好铁律',
        content: note,
        taskId,
        kind: 'feedback',
      });
    }
  }

  /**
   * Builds compact, token-budgeted long-term memory & assigned skill context
   * for injection into CLI prompts before execution.
   */
  async buildPromptContext(
    room: RoomConfig,
    agent: AgentProfile,
    maxChars = 2600,
  ): Promise<{ memoryContext: string; skillContext: string }> {
    await this.ensureRoomMemoryInitialized(room);
    const paths = this.getAgentPaths(room.folderPath, agent.id);
    const [sharedRaw, playbookRaw, memoryRaw] = await Promise.all([
      this.readTextSafe(paths.sharedMemoryPath),
      this.readTextSafe(paths.playbookPath),
      this.readTextSafe(paths.memoryPath),
    ]);

    const trimBlock = (text: string, limit: number) => {
      const clean = text.trim();
      if (clean.length <= limit) return clean;
      return `${clean.slice(0, limit)}\n...(完整内容见磁盘文件)`;
    };

    const eachBudget = Math.max(500, Math.floor(maxChars / 3));
    const memorySections = [
      `[Agent Identity & Folder Memory]`,
      `- 当前员工 ID: \`${agent.id}\` | 姓名: ${agent.name} (${agent.title})`,
      ...(room.previewUrl
        ? [`- 工作区关联在线预览站点: ${room.previewUrl}`]
        : []),
      `- 你的专属长期记忆目录: \`${paths.agentFolder}\``,
      '',
      `### 工作室公共记忆 (shared.md)`,
      trimBlock(sharedRaw, eachBudget),
      '',
      `### 你的进化 SOP (playbook.md)`,
      trimBlock(playbookRaw, eachBudget),
      '',
      `### 你的长期记忆 (memory.md)`,
      trimBlock(memoryRaw, eachBudget),
      ...(agent.roleType === 'lead'
        ? [
            '',
            '[主管派单与验收规则，优先于旧 SOP]',
            `- 需要人工确认或跨重启跟进时，用 start_workflow 指定专员并返回运行 ID。已提交的工作流在工作室内跟进，同一事项不要再用 delegate_task 重复派发。`,
            ...(!agent.instructions?.includes(LEAD_REVIEW_PROTOCOL)
              ? [LEAD_REVIEW_PROTOCOL]
              : []),
            '- 仅在需要核实某份日志时调用 `recall_task_log`。',
          ]
        : []),
      '',
      `[执行流程自我优化协议]`,
      `- 执行任务时若探明了新的关键文件路径、修复了隐蔽坑点、或总结出更稳妥的验证步骤：`,
      `  1) 可直接调用 Orchestrator MCP 工具 \`record_memory(agentId="${agent.id}", ...)\` 或 \`evolve_playbook(agentId="${agent.id}", ...)\` 实时写入你的专属文件夹；`,
      `  2) 或在最终回复末尾附带 \`<!-- MEMORY_NOTE: 新掌握的事实/避坑结论 -->\` / \`<!-- PLAYBOOK_RULE: 下次执行流程改进项 -->\`，系统会自动归档到你的长期记忆目录。`,
    ];

    // Resolve bound skills from room.skills AND parent/workspace .agents/skills
    const enabledRoomSkills = new Map(
      room.skills.filter((s) => s.enabled).map((s) => [s.id, s.path]),
    );
    const resolvedSkills: Array<{ id: string; path: string }> = [];
    const skillIds =
      agent.skills.length > 0
        ? agent.skills
        : agent.roleType === 'lead'
          ? Array.from(enabledRoomSkills.keys())
          : [];

    for (const id of skillIds) {
      const fromRoom = enabledRoomSkills.get(id);
      if (fromRoom && existsSync(fromRoom)) {
        resolvedSkills.push({ id, path: fromRoom });
        continue;
      }
      const candidates = [
        join(room.folderPath, '.agents', 'skills', id, 'SKILL.md'),
        resolve(room.folderPath, '..', '.agents', 'skills', id, 'SKILL.md'),
      ];
      const hit = candidates.find((p) => existsSync(p));
      if (hit) {
        resolvedSkills.push({ id, path: hit });
      }
    }

    const skillContext =
      resolvedSkills.length > 0
        ? [
            `[已挂载专业 Skills（涉及相关领域时请先读取对应 SKILL.md 遵循最佳实践）]`,
            ...resolvedSkills.map((s) => `- \`${s.id}\`: \`${s.path}\``),
          ].join('\n')
        : '';

    return {
      memoryContext: memorySections.join('\n'),
      skillContext,
    };
  }
}
