import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import type {
  AgentProfile,
  FileContentPreview,
  McpServerConfig,
  CliProvider,
  ProviderAvailability,
  RoomConfig,
  SkillAssignment,
} from '@agent-office/shared';
import { MemoryService } from '../memory/memory.service';
import { modelSettings } from '../common/cli-effort';
import {
  assertPathInsideRoot,
  atomicWriteFile,
  readBoundedTextFile,
  sanitizeCliIdentifier,
  withFileLock,
} from '../common/fs-safety';
import { LEAD_REVIEW_PROTOCOL } from '../common/orchestrator-tools';
import { RuntimeService } from '../runtime/runtime.service';
import { TerminalService } from '../terminal/terminal.service';
import {
  ConfigSyncService,
  isReservedMcpServerName,
  MCP_ENV_KEY_PATTERN,
  toMcpTomlSectionKey,
} from '../sync/config-sync.service';
import { StateStoreService } from '../store/state-store.service';
import type {
  AddAgentDto,
  CreateRoomDto,
  CreateStandaloneStudioDto,
  UpdateAgentDto,
  UpdateRoomDto,
  UpsertSkillDto,
} from './dto';
import {
  APPROVAL_POLICIES,
  CLI_PROVIDERS,
  isCliProvider,
  isSafeSkillId,
  MCP_SERVER_NAME_PATTERN,
  MCP_TRANSPORTS,
} from './dto/constants';
import {
  buildBlueprintRoom,
  DEFAULT_WORKSPACE_BLUEPRINTS,
} from './presets/default-workspaces.preset';
import {
  buildStandaloneSiteAgents,
  buildStandaloneSiteQuickPrompts,
  buildStandaloneSiteSharedMemory,
  STANDALONE_SITE_DEFAULT_NAME,
  STANDALONE_SITE_DEFAULT_PREVIEW_URL,
  STANDALONE_SITE_DESCRIPTION,
  STANDALONE_SITE_SKILL_IDS,
} from './presets/standalone-site.preset';
import {
  folderKey,
  parseRoom,
  RoomHistory,
  type RoomBackup,
} from './room-history';
export interface FileEntry {
  name: string;
  type: 'file' | 'dir';
  path: string;
}

interface RegistryFile {
  roomFolders: string[];
  removedFolders?: string[];
}

export interface RoomRecoveryEntry {
  key: string;
  folderPath: string;
  roomId?: string;
  name?: string;
  issue?: string;
  removed: boolean;
  backups: RoomBackup[];
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** MCP server as submitted by clients; `enabled` defaults to true. */
export type McpServerInput = Omit<McpServerConfig, 'enabled'> & {
  enabled?: boolean;
};

/** Trims string input; anything else (missing field, number, object) becomes ''. */
function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Owns the in-memory room registry and every room mutation. The canonical room config lives in
 * `<folder>/.agent-office/room.json`; every mutation goes through `editRoom` (folder lock, disk
 * version check, history backup, atomic replace). SQLite only maps room ids to folders. Methods
 * are also called directly by tests with plain objects, so input guards live here in addition to
 * the controller's `ValidationPipe` DTOs.
 *
 * Managed provider configs (`.codex/config.toml`, `.agents/mcp_config.json`, `.agent-office/AGENTS.md`)
 * are re-synced only when a field that feeds them changes, tracked per folder by a signature.
 */
@Injectable()
export class RoomsService implements OnModuleInit {
  private readonly logger = new Logger(RoomsService.name);
  private readonly rooms = new Map<string, RoomConfig>();
  private readonly legacyRegistryPath: string;
  private readonly memory: MemoryService;
  private readonly history: RoomHistory;
  private readonly folders = new Map<string, string>();
  private readonly removed = new Set<string>();
  private readonly issues = new Map<string, string>();
  private readonly diskVersions = new Map<string, string>();
  private damagedRegistry = false;
  /** Keyed by folderKey; see `buildConfigSignature`. */
  private readonly syncedConfigSignatures = new Map<string, string>();

  constructor(
    private readonly configSync: ConfigSyncService,
    private readonly stateStore: StateStoreService,
    @Optional() memoryService?: MemoryService,
    @Optional() private readonly runtime?: RuntimeService,
    @Optional() private readonly terminals?: TerminalService,
  ) {
    this.memory = memoryService ?? new MemoryService();
    this.history = new RoomHistory(this.stateStore.dataDir);
    this.legacyRegistryPath = join(
      this.stateStore.dataDir,
      'rooms-registry.json',
    );
  }

  async onModuleInit(): Promise<void> {
    await this.loadRegistry();
  }

  listRooms(): RoomConfig[] {
    return Array.from(this.rooms.values());
  }

  getRoom(roomId: string): RoomConfig {
    const room = this.rooms.get(roomId);
    if (!room) {
      throw new NotFoundException(`Room ${roomId} not found`);
    }
    return room;
  }

  async createRoom(
    dto: CreateRoomDto,
    catalog?: ProviderAvailability,
  ): Promise<RoomConfig> {
    const name = trimmedString(dto?.name);
    const folderInput = trimmedString(dto?.folderPath);
    if (!name || !folderInput) {
      throw new BadRequestException('name and folderPath are required');
    }
    if (dto.leadProvider !== undefined && !isCliProvider(dto.leadProvider)) {
      throw new BadRequestException(
        `leadProvider must be one of: ${CLI_PROVIDERS.join(', ')}`,
      );
    }
    const leadModel = sanitizeCliIdentifier(
      trimmedString(dto.leadModel) || undefined,
      'model',
    );
    const absPath = resolve(folderInput);
    const key = folderKey(absPath);
    const path = await this.roomPath(absPath);
    // Only ENOENT on a previously unknown folder means a new workspace.
    if (this.folders.has(key) || (await readOptional(path)) !== undefined) {
      return this.reopen(absPath);
    }

    const now = new Date().toISOString();
    const leadId = 'lead';
    const room: RoomConfig = {
      id: randomUUID(),
      name,
      folderPath: absPath,
      description: trimmedString(dto.description),
      previewUrl: trimmedString(dto.previewUrl) || undefined,
      quickPrompts: dto.quickPrompts,
      theme: dto.theme ?? 'modern',
      leadAgentId: leadId,
      agents: [
        {
          id: leadId,
          name: '主管',
          title: `${name}主管`,
          roleType: 'lead',
          provider: dto.leadProvider ?? 'antigravity',
          ...modelSettings(
            dto.leadProvider ?? 'antigravity',
            leadModel,
            dto.leadReasoningEffort,
            catalog,
          ),
          instructions:
            '你是当前工作目录的常驻轻量主管（Thin Router）。理解需求后将独立子任务并行派给专员。' +
            LEAD_REVIEW_PROTOCOL +
            '按需用 recall_task_log 查阅日志，汇总结果并通过 record_memory 记录关键架构事实。',
          skills: [],
          mcpServers: [],
          avatar: { sprite: 'lead', deskIndex: 0, accentColor: '#4644ce' },
        },
      ],
      mcpServers: [],
      skills: [],
      createdAt: now,
      updatedAt: now,
    };

    return this.createConfig(room);
  }

  // A checked-out room.json cannot grant permission to run install hooks on a new machine.
  private environmentGrant(room: RoomConfig) {
    const key = createHash('sha256')
      .update(JSON.stringify([room.id, folderKey(room.folderPath)]))
      .digest('hex');
    return join(this.stateStore.dataDir, 'project-environments', key);
  }

  // A checked-out room.json cannot silently grant unrestricted full_access on a new machine.
  private fullAccessGrant(room: RoomConfig) {
    const key = createHash('sha256')
      .update(JSON.stringify([room.id, folderKey(room.folderPath)]))
      .digest('hex');
    return join(this.stateStore.dataDir, 'full-access-grants', key);
  }

  async updateRoom(roomId: string, dto: UpdateRoomDto): Promise<RoomConfig> {
    return this.editRoom(roomId, async (room) => {
      if (dto.projectEnvironment !== undefined) {
        if (typeof dto.projectEnvironment !== 'boolean')
          throw new BadRequestException('开发环境设置必须为布尔值');
        this.assertIdle(room.id);
        const grant = this.environmentGrant(room);
        if (dto.projectEnvironment) {
          await mkdir(join(this.stateStore.dataDir, 'project-environments'), {
            recursive: true,
          });
          await atomicWriteFile(grant, 'enabled');
        } else await rm(grant, { force: true });
        room.projectEnvironment = dto.projectEnvironment;
      }
      if (dto.approvalPolicy !== undefined) {
        if (
          !(APPROVAL_POLICIES as readonly string[]).includes(dto.approvalPolicy)
        ) {
          throw new BadRequestException('无效的权限批准策略');
        }
        const grant = this.fullAccessGrant(room);
        if (dto.approvalPolicy === 'full_access') {
          await mkdir(join(this.stateStore.dataDir, 'full-access-grants'), {
            recursive: true,
          });
          await atomicWriteFile(grant, 'enabled');
        } else {
          await rm(grant, { force: true });
        }
        room.approvalPolicy = dto.approvalPolicy;
      }
      if (typeof dto.name === 'string')
        room.name = dto.name.trim() || room.name;
      if (typeof dto.description === 'string')
        room.description = dto.description;
      if (typeof dto.previewUrl === 'string') {
        room.previewUrl = dto.previewUrl.trim() || undefined;
      }
      if (dto.quickPrompts !== undefined) {
        room.quickPrompts = dto.quickPrompts;
      }
      if (dto.theme !== undefined) room.theme = dto.theme;
      return room;
    });
  }

  /**
   * Unregisters a room. Queued and running tasks are stopped first, while the room is still
   * registered, so no CLI process keeps writing into a folder the office no longer tracks;
   * anything still in flight afterwards (e.g. a pending review) blocks the removal.
   * Folder contents are left untouched.
   */
  async removeRoom(roomId: string): Promise<{ removed: boolean }> {
    const { folderPath } = this.getRoom(roomId);
    await this.runtime?.stopRoomTasks(roomId);
    return withFileLock(await this.roomPath(folderPath), async () => {
      const room = this.getRoom(roomId);
      this.assertIdle(roomId);
      const key = folderKey(folderPath);
      await this.history.remember(room);
      this.stateStore.removeRegisteredRoom(roomId);
      this.removed.add(key);
      this.rooms.delete(roomId);
      this.terminals?.stopMember(roomId);
      this.diskVersions.delete(key);
      this.issues.delete(key);
      this.syncedConfigSignatures.delete(key);
      this.memory.invalidateRoomMemoryCache(room);
      await this.saveLegacyMirror();
      this.stateStore.notifyStateChange();
      return { removed: true };
    });
  }

  async listRoomFiles(roomId: string, subPath = ''): Promise<FileEntry[]> {
    const room = this.getRoom(roomId);
    const targetDir = await assertPathInsideRoot(
      room.folderPath,
      subPath || '.',
    );

    const entries = await readdir(targetDir, { withFileTypes: true });
    return entries
      .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
      .map((e) => ({
        name: e.name,
        type: (e.isDirectory() ? 'dir' : 'file') as 'file' | 'dir',
        path: subPath ? `${subPath}/${e.name}` : e.name,
      }))
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }

  async readRoomFilePreview(
    roomId: string,
    relPath: string,
  ): Promise<FileContentPreview> {
    const room = this.getRoom(roomId);
    const cleaned = (relPath ?? '').trim();
    if (!cleaned) {
      throw new BadRequestException('File path is required');
    }
    const targetFile = await assertPathInsideRoot(room.folderPath, cleaned);

    const base = basename(targetFile).toLowerCase();
    if (
      base === '.env' ||
      (base.startsWith('.env.') && base !== '.env.example')
    ) {
      return {
        path: cleaned,
        size: 0,
        truncated: false,
        content:
          '# 安全保护提示\n出于密钥安全考虑，已屏蔽 .env 敏感环境变量文件的明文预览。',
      };
    }

    const bounded = await readBoundedTextFile(targetFile, 48 * 1024);
    return {
      path: cleaned,
      size: bounded.size,
      truncated: bounded.truncated,
      content: bounded.content,
    };
  }

  async addAgent(
    roomId: string,
    dto: AddAgentDto,
    catalog?: ProviderAvailability,
  ): Promise<AgentProfile> {
    const name = trimmedString(dto?.name);
    if (!name) {
      throw new BadRequestException('Agent name is required');
    }
    if (!isCliProvider(dto.provider)) {
      throw new BadRequestException(
        `provider must be one of: ${CLI_PROVIDERS.join(', ')}`,
      );
    }
    const model = sanitizeCliIdentifier(
      trimmedString(dto.model) || undefined,
      'model',
    );
    const skills = this.assertSkillIdList(dto.skills);
    return this.editRoom(roomId, (room) => {
      const agent: AgentProfile = {
        id: randomUUID().slice(0, 8),
        name,
        title: trimmedString(dto.title) || 'Worker',
        roleType: 'worker',
        provider: dto.provider,
        ...modelSettings(dto.provider, model, dto.reasoningEffort, catalog),
        instructions: trimmedString(dto.instructions),
        skills,
        mcpServers: dto.mcpServers ?? [],
        avatar: {
          sprite:
            trimmedString(dto.sprite) ||
            (dto.provider === 'codex' ? 'developer' : 'researcher'),
          deskIndex: room.agents.length,
          accentColor: dto.provider === 'codex' ? '#34d399' : '#a78bfa',
        },
      };
      room.agents.push(agent);
      return agent;
    });
  }

  async updateAgent(
    roomId: string,
    agentId: string,
    dto: UpdateAgentDto,
    catalogs?: Partial<Record<CliProvider, ProviderAvailability>>,
  ): Promise<AgentProfile> {
    if (dto.provider !== undefined && !isCliProvider(dto.provider)) {
      throw new BadRequestException(
        `provider must be one of: ${CLI_PROVIDERS.join(', ')}`,
      );
    }
    const nextModel =
      dto.model !== undefined
        ? sanitizeCliIdentifier(trimmedString(dto.model) || undefined, 'model')
        : undefined;
    const nextSkills =
      dto.skills !== undefined ? this.assertSkillIdList(dto.skills) : undefined;
    return this.editRoom(roomId, (room) => {
      const agent = room.agents.find((a) => a.id === agentId);
      if (!agent) {
        throw new NotFoundException(`Agent ${agentId} not found`);
      }
      if (typeof dto.name === 'string')
        agent.name = dto.name.trim() || agent.name;
      if (typeof dto.title === 'string')
        agent.title = dto.title.trim() || agent.title;
      if (
        dto.provider !== undefined ||
        dto.model !== undefined ||
        dto.reasoningEffort !== undefined
      ) {
        const provider = dto.provider ?? agent.provider;
        const changed = provider !== agent.provider;
        const model =
          dto.model !== undefined
            ? nextModel
            : changed
              ? undefined
              : agent.model;
        const reset =
          changed ||
          (dto.model !== undefined &&
            (nextModel ?? '') !== (agent.model ?? ''));
        const effort =
          dto.reasoningEffort !== undefined
            ? dto.reasoningEffort
            : reset
              ? undefined
              : agent.reasoningEffort;
        Object.assign(
          agent,
          { provider },
          modelSettings(provider, model, effort, catalogs?.[provider]),
        );
      }
      if (typeof dto.instructions === 'string')
        agent.instructions = dto.instructions;
      if (typeof dto.sprite === 'string') agent.avatar.sprite = dto.sprite;
      if (nextSkills !== undefined) agent.skills = nextSkills;
      if (dto.mcpServers !== undefined) agent.mcpServers = dto.mcpServers;

      return agent;
    });
  }

  async removeAgent(
    roomId: string,
    agentId: string,
  ): Promise<{ removed: boolean }> {
    return this.editRoom(roomId, (room) => {
      if (agentId === room.leadAgentId) {
        throw new BadRequestException('Cannot delete the room lead agent');
      }
      const idx = room.agents.findIndex((a) => a.id === agentId);
      if (idx === -1) {
        throw new NotFoundException(`Agent ${agentId} not found`);
      }
      room.agents.splice(idx, 1);
      return { removed: true };
    });
  }

  async upsertSkill(
    roomId: string,
    dto: UpsertSkillDto,
  ): Promise<SkillAssignment> {
    const safeId = trimmedString(dto?.id)
      .replace(/[^a-zA-Z0-9_-]/g, '-')
      .replace(/^[-_]+/, '')
      .toLowerCase();
    if (!safeId || !isSafeSkillId(safeId)) {
      throw new BadRequestException('Valid skill id is required');
    }
    if (typeof dto.content !== 'string') {
      throw new BadRequestException('Skill content is required');
    }
    // Front-matter is line based, so a multi-line description would inject extra YAML keys.
    const description =
      trimmedString(dto.description).replace(/\s+/g, ' ') || safeId;
    return this.editRoom(roomId, async (room) => {
      const skillDir = await assertPathInsideRoot(
        room.folderPath,
        join('.agents', 'skills', safeId),
      );
      await mkdir(skillDir, { recursive: true });
      const skillFile = await assertPathInsideRoot(skillDir, 'SKILL.md');

      const markdown = dto.content.startsWith('---')
        ? dto.content
        : [
            '---',
            `name: ${safeId}`,
            `description: ${description}`,
            '---',
            '',
            dto.content,
            '',
          ].join('\n');

      await atomicWriteFile(skillFile, markdown);

      const existing = room.skills.find((s) => s.id === safeId);
      if (existing) {
        existing.path = skillFile;
        if (typeof dto.enabled === 'boolean') existing.enabled = dto.enabled;
      } else {
        room.skills.push({
          id: safeId,
          path: skillFile,
          enabled: typeof dto.enabled === 'boolean' ? dto.enabled : true,
        });
      }

      return room.skills.find((s) => s.id === safeId)!;
    });
  }

  async toggleSkill(
    roomId: string,
    skillId: string,
    enabled: boolean,
  ): Promise<SkillAssignment> {
    if (typeof enabled !== 'boolean') {
      throw new BadRequestException('enabled must be a boolean');
    }
    return this.editRoom(roomId, (room) => {
      const skill = room.skills.find((s) => s.id === skillId);
      if (!skill) {
        throw new NotFoundException(`Skill ${skillId} not found`);
      }
      skill.enabled = enabled;
      return skill;
    });
  }

  async removeSkill(
    roomId: string,
    skillId: string,
  ): Promise<{ removed: boolean }> {
    if (!isSafeSkillId(skillId)) {
      throw new BadRequestException('Invalid skill id');
    }
    return this.editRoom(roomId, async (room) => {
      const idx = room.skills.findIndex((s) => s.id === skillId);
      if (idx === -1) {
        throw new NotFoundException(`Skill ${skillId} not found`);
      }
      room.skills.splice(idx, 1);
      for (const agent of room.agents) {
        agent.skills = agent.skills.filter((s) => s !== skillId);
      }
      const skillDir = join(room.folderPath, '.agents', 'skills', skillId);
      // Validate the real path but unlink the skill itself, never the target of a symlink.
      // A skill folder that resolves outside the workspace is only unregistered.
      const insideWorkspace = await assertPathInsideRoot(
        join(room.folderPath, '.agents', 'skills'),
        skillId,
      ).then(
        () => true,
        () => false,
      );
      if (insideWorkspace) {
        await rm(skillDir, { recursive: true, force: true });
      }
      return { removed: true };
    });
  }

  async upsertMcpServer(
    roomId: string,
    config: McpServerInput,
  ): Promise<McpServerConfig> {
    return this.editRoom(roomId, (room) => {
      const normalized = this.normalizeMcpServer(room, config);

      const idx = room.mcpServers.findIndex((s) => s.name === normalized.name);
      if (idx >= 0) {
        room.mcpServers[idx] = normalized;
      } else {
        room.mcpServers.push(normalized);
      }

      return normalized;
    });
  }

  async toggleMcpServer(
    roomId: string,
    serverName: string,
    enabled: boolean,
  ): Promise<McpServerConfig> {
    if (typeof enabled !== 'boolean') {
      throw new BadRequestException('enabled must be a boolean');
    }
    return this.editRoom(roomId, (room) => {
      const srv = room.mcpServers.find((s) => s.name === serverName);
      if (!srv) {
        throw new NotFoundException(`MCP server ${serverName} not found`);
      }
      srv.enabled = enabled;
      return srv;
    });
  }

  async removeMcpServer(
    roomId: string,
    serverName: string,
  ): Promise<{ removed: boolean }> {
    return this.editRoom(roomId, (room) => {
      const idx = room.mcpServers.findIndex((s) => s.name === serverName);
      if (idx === -1) {
        throw new NotFoundException(`MCP server ${serverName} not found`);
      }
      room.mcpServers.splice(idx, 1);
      for (const agent of room.agents) {
        agent.mcpServers = agent.mcpServers.filter((m) => m !== serverName);
      }
      return { removed: true };
    });
  }

  /** Read and validate an existing configuration without replacing it on failure. */
  async loadRoomFromDisk(
    folderPath: string,
    sync = false,
  ): Promise<RoomConfig> {
    const folder = resolve(folderPath);
    const key = folderKey(folder);
    this.folders.set(key, folder);
    try {
      const path = await this.roomPath(folder);
      return await withFileLock(path, async () => {
        let raw = await readOptional(path);
        if (raw === undefined)
          throw new BadRequestException(
            '未找到 room.json，请检查目录是否可访问，或选择备份恢复。',
          );
        const room = this.sanitizeLoadedRoom(parseRoom(raw, folder));
        this.assertIdentity(room);
        if (sync) this.assertIdle(room.id);
        this.issues.delete(key);
        const migrated = room.agents.filter(
          (agent) => String(agent.provider) === 'mastra',
        );
        if (migrated.length) {
          for (const agent of migrated) {
            agent.provider = 'factory';
            delete agent.model;
            delete agent.reasoningEffort;
            this.stateStore.clearAgentSession(room.id, agent.id);
          }
          room.updatedAt = new Date().toISOString();
          try {
            const backup = await assertPathInsideRoot(
              folder,
              path + '.before-factory.json',
            );
            await writeFile(backup, raw, {
              encoding: 'utf-8',
              flag: 'wx',
            }).catch((error) => {
              if (error.code !== 'EEXIST') throw error;
            });
            const migratedRaw = JSON.stringify(room, null, 2);
            await atomicWriteFile(path, migratedRaw);
            raw = migratedRaw;
          } catch (error) {
            this.report(folder, 'Factory 配置迁移尚未保存', error);
          }
        }
        await this.activate(room, raw, sync);
        return room;
      });
    } catch (error) {
      this.report(folder, '工作室加载失败', error);
      throw error;
    }
  }

  /**
   * Creates the pre-configured Standalone Website Growth & Optimization Studio (roster and prompts
   * in `presets/standalone-site.preset.ts`) for an existing project folder. A preset may only
   * initialize a new folder, never replace its existing team.
   */
  async createStandaloneSiteStudio(
    dto?: CreateStandaloneStudioDto,
  ): Promise<RoomConfig> {
    const folderInput = trimmedString(dto?.folderPath);
    if (!folderInput) {
      throw new BadRequestException(
        'folderPath is required: 请填写独立站项目所在的本地文件夹路径',
      );
    }
    const folderPath = resolve(folderInput);
    if (!existsSync(folderPath)) {
      throw new BadRequestException(`目标独立站文件夹不存在: ${folderPath}`);
    }
    const previewUrl =
      trimmedString(dto?.previewUrl) || STANDALONE_SITE_DEFAULT_PREVIEW_URL;
    const roomName = trimmedString(dto?.name) || STANDALONE_SITE_DEFAULT_NAME;
    const now = new Date().toISOString();

    // Discover shared workspace skills in the project or its parent `.agents/skills`
    const discoveredSkills: SkillAssignment[] = [];
    for (const skillId of STANDALONE_SITE_SKILL_IDS) {
      const candidates = [
        join(folderPath, '.agents', 'skills', skillId, 'SKILL.md'),
        resolve(folderPath, '..', '.agents', 'skills', skillId, 'SKILL.md'),
      ];
      const found = candidates.find((p) => existsSync(p));
      if (found) {
        discoveredSkills.push({
          id: skillId,
          path: found,
          enabled: true,
        });
      }
    }

    const room: RoomConfig = {
      id: randomUUID(),
      name: roomName,
      folderPath,
      description: STANDALONE_SITE_DESCRIPTION,
      previewUrl,
      quickPrompts: buildStandaloneSiteQuickPrompts(previewUrl),
      theme: 'studio',
      leadAgentId: 'lead',
      agents: buildStandaloneSiteAgents(previewUrl, discoveredSkills),
      mcpServers: [],
      skills: discoveredSkills,
      createdAt: now,
      updatedAt: now,
    };

    const sharedMemory = buildStandaloneSiteSharedMemory(
      roomName,
      folderPath,
      previewUrl,
    );
    const created = await this.createConfig(room, sharedMemory);
    if (dto?.overwriteMemory) {
      await this.memory.ensureRoomMemoryInitialized(created, {
        sharedMemory,
        overwrite: true,
      });
    }
    return created;
  }
  private async loadRegistry(): Promise<void> {
    const registered = this.stateStore.listRegisteredFolders();
    let validMirror = true;
    try {
      const raw = await readOptional(this.legacyRegistryPath);
      if (raw !== undefined) {
        const data = JSON.parse(raw) as RegistryFile;
        if (
          !Array.isArray(data.roomFolders) ||
          !Array.isArray(data.removedFolders ?? [])
        ) {
          throw new Error('Invalid workspace registry');
        }
        for (const folder of data.removedFolders ?? []) {
          if (typeof folder !== 'string' || !folder.trim()) continue;
          this.folders.set(folderKey(folder), resolve(folder));
          this.removed.add(folderKey(folder));
        }
        registered.push(...data.roomFolders);
      }
    } catch (error) {
      validMirror = false;
      this.logger.warn('无法读取工作室注册表，将保留原文件：' + String(error));
      this.damagedRegistry = true;
    }

    for (const folder of registered) {
      if (typeof folder !== 'string' || !folder.trim()) continue;
      const key = folderKey(folder);
      this.folders.set(key, resolve(folder));
      this.removed.delete(key);
    }
    for (const [key, folder] of this.folders) {
      if (this.removed.has(key)) continue;
      // loadRoomFromDisk records failures for recovery; do not discard missing drives.
      await this.loadRoomFromDisk(folder).catch(() => undefined);
    }
    const initMarker = join(this.stateStore.dataDir, '.initialized-v1');
    if (!this.folders.size && validMirror && !existsSync(initMarker)) {
      await this.seedDefaultWorkspaces();
      await writeFile(initMarker, new Date().toISOString(), 'utf-8');
    }
  }

  /**
   * Clears existing registered rooms and seeds clean, structured starter workspaces.
   */
  async resetToDefaultWorkspaces(): Promise<RoomConfig[]> {
    const previous = this.listRooms();
    if (this.runtime) {
      await Promise.all(previous.map((r) => this.runtime!.stopRoomTasks(r.id)));
    }
    for (const room of previous) {
      this.assertIdle(room.id);
      await this.history.remember(room);
    }
    for (const room of previous) {
      this.memory.invalidateRoomMemoryCache(room);
      this.terminals?.stopMember(room.id);
    }
    for (const key of this.folders.keys()) this.removed.add(key);
    this.rooms.clear();
    this.diskVersions.clear();
    this.issues.clear();
    this.syncedConfigSignatures.clear();
    this.stateStore.clearAllData();
    await this.saveLegacyMirror();
    const seeded = await this.seedDefaultWorkspaces(true);
    const initMarker = join(this.stateStore.dataDir, '.initialized-v1');
    await writeFile(initMarker, new Date().toISOString(), 'utf-8');
    return seeded;
  }

  private async seedDefaultWorkspaces(reset = false): Promise<RoomConfig[]> {
    const baseDir = join(this.stateStore.dataDir, 'workspaces');
    await mkdir(baseDir, { recursive: true });

    const createdRooms: RoomConfig[] = [];

    for (const bp of DEFAULT_WORKSPACE_BLUEPRINTS) {
      const folderPath = resolve(baseDir, bp.slug);
      await mkdir(folderPath, { recursive: true });
      const room = buildBlueprintRoom(bp, folderPath);

      if (
        !reset &&
        (await readOptional(await this.roomPath(folderPath))) !== undefined
      ) {
        // A lost registry does not mean a default project is empty.
        const loaded = await this.loadRoomFromDisk(folderPath, true).catch(
          () => undefined,
        );
        if (loaded) createdRooms.push(loaded);
      } else {
        createdRooms.push(await this.createConfig(room, undefined, reset));
      }
    }

    await this.saveLegacyMirror();
    return createdRooms;
  }

  private async saveLegacyMirror(): Promise<void> {
    await withFileLock(this.legacyRegistryPath, async () => {
      const payload = {
        roomFolders: [] as string[],
        removedFolders: [] as string[],
      };
      for (const [key, folder] of this.folders) {
        (this.removed.has(key)
          ? payload.removedFolders
          : payload.roomFolders
        ).push(folder);
      }
      if (this.damagedRegistry) {
        const raw = await readOptional(this.legacyRegistryPath);
        if (raw !== undefined) {
          const backup = await assertPathInsideRoot(
            this.stateStore.dataDir,
            'rooms-registry-' + randomUUID() + '.damaged',
          );
          await atomicWriteFile(backup, raw);
        }
        this.damagedRegistry = false;
      }
      await atomicWriteFile(
        this.legacyRegistryPath,
        JSON.stringify(payload, null, 2),
      );
    });
  }

  private roomPath(folder: string) {
    return assertPathInsideRoot(folder, join('.agent-office', 'room.json'));
  }

  private assertIdle(roomId: string): void {
    if (
      this.stateStore
        .snapshotTasks()
        .some(
          (task) =>
            task.roomId === roomId &&
            (['queued', 'running', 'waiting_approval'].includes(task.status) ||
              ['pending', 'reviewing', 'reworking'].includes(
                task.review?.status ?? '',
              )),
        )
    ) {
      throw new ConflictException(
        '工作室还有进行中的任务，请等待任务结束后再操作。',
      );
    }
  }

  private assertIdentity(room: RoomConfig): void {
    const key = folderKey(room.folderPath);
    const previous = this.rooms.get(room.id);
    if (previous && folderKey(previous.folderPath) !== key) {
      throw new ConflictException('工作室 ID 与其他目录冲突，已保留原工作室。');
    }
    if (
      this.listRooms().some(
        (other) => folderKey(other.folderPath) === key && other.id !== room.id,
      )
    ) {
      throw new ConflictException(
        '此目录的工作室 ID 已变化，无法覆盖已有工作室。',
      );
    }
  }

  private report(folder: string, message: string, error: unknown): void {
    const key = folderKey(folder);
    const detail = error instanceof Error ? error.message : String(error);
    const issue = message + '：' + detail;
    this.logger.warn(folder + ' ' + issue);
    this.issues.set(key, issue);
  }

  /**
   * Managed provider configs are re-synced only when a field that feeds them changed since the
   * last successful sync (see `buildConfigSignature`); `force` bypasses the check.
   */
  private async sync(room: RoomConfig, force = false): Promise<void> {
    const key = folderKey(room.folderPath);
    const signature = this.buildConfigSignature(room);
    if (!force && this.syncedConfigSignatures.get(key) === signature) return;
    try {
      await this.configSync.syncRoom(room);
      this.syncedConfigSignatures.set(key, signature);
    } catch (error) {
      this.syncedConfigSignatures.delete(key);
      this.report(room.folderPath, '工作室已保留，CLI 配置同步失败', error);
    }
  }

  /** Refresh after the server port is known. One invalid provider file must not abort startup. */
  async refreshConfigSync(): Promise<void> {
    for (const room of this.listRooms()) await this.sync(room, true);
  }

  /** Commit only after reading or writing a valid file. Secondary failures stay recoverable. */
  private async activate(
    room: RoomConfig,
    raw: string,
    sync: boolean,
    sharedMemory?: string,
  ): Promise<void> {
    const key = folderKey(room.folderPath);
    this.assertIdentity(room);
    if (room.projectEnvironment !== undefined) {
      room.projectEnvironment =
        room.projectEnvironment === true &&
        (await readOptional(this.environmentGrant(room))) === 'enabled';
    }
    if (room.approvalPolicy !== undefined) {
      if (
        !(APPROVAL_POLICIES as readonly string[]).includes(room.approvalPolicy)
      ) {
        delete room.approvalPolicy;
      } else if (room.approvalPolicy === 'full_access') {
        const granted =
          (await readOptional(this.fullAccessGrant(room))) === 'enabled';
        if (!granted) {
          room.approvalPolicy = 'auto';
        }
      }
    }
    const previous = this.rooms.get(room.id);
    if (!previous)
      this.stateStore.upsertRegisteredRoom(room.id, room.folderPath);
    for (const agent of previous?.agents ?? []) {
      const next = room.agents.find((candidate) => candidate.id === agent.id);
      if (next?.provider !== agent.provider) {
        this.stateStore.clearAgentSession(room.id, agent.id);
      }
      if (!next) this.terminals?.stopMember(room.id, agent.id);
    }
    this.folders.set(key, room.folderPath);
    this.removed.delete(key);
    this.diskVersions.set(key, raw);
    if (previous) {
      // Preserve references held by callers, but also remove settings absent in an older version.
      for (const field of Object.keys(previous)) {
        if (!Object.hasOwn(room, field))
          Reflect.deleteProperty(previous, field);
      }
      Object.defineProperties(previous, Object.getOwnPropertyDescriptors(room));
    } else {
      this.rooms.set(room.id, room);
    }
    try {
      await this.history.remember(room);
    } catch (error) {
      this.report(room.folderPath, '工作室已保留，配置备份失败', error);
    }
    try {
      await this.memory.ensureRoomMemoryInitialized(room, { sharedMemory });
    } catch (error) {
      this.report(room.folderPath, '工作室已保留，记忆初始化失败', error);
    }
    if (sync) {
      await this.sync(room);
      this.stateStore.notifyStateChange();
    }
  }

  private async writeConfig(
    room: RoomConfig,
    path: string,
    sharedMemory?: string,
  ): Promise<void> {
    const raw = JSON.stringify(room, null, 2);
    parseRoom(raw, room.folderPath);
    await atomicWriteFile(path, raw);
    this.issues.delete(folderKey(room.folderPath));
    await this.activate(room, raw, true, sharedMemory);
  }

  private async createConfig(
    room: RoomConfig,
    sharedMemory?: string,
    reset = false,
  ): Promise<RoomConfig> {
    const folder = room.folderPath;
    const path = await this.roomPath(folder);
    await withFileLock(path, async () => {
      const existing = await readOptional(path);
      if (
        !reset &&
        (this.folders.has(folderKey(folder)) || existing !== undefined)
      ) {
        throw new ConflictException(
          '目录已有工作室，请使用“新建工作区”打开原配置，或从“工作室恢复”找回。',
        );
      }
      if (existing !== undefined)
        await this.backupSource(folder, existing, room.id);
      const ignore = await assertPathInsideRoot(
        folder,
        join('.agent-office', '.gitignore'),
      );
      if ((await readOptional(ignore)) === undefined) {
        await atomicWriteFile(
          ignore,
          '# Ephemeral Super-Agent runtime artifacts\nruns/\nworktrees/\nbackups/\n',
        );
      }
      await this.writeConfig(room, path, sharedMemory);
    });
    await this.saveLegacyMirror();
    return room;
  }

  /** Serialize read, draft mutation, backup and atomic replacement as one folder operation. */
  private async editRoom<T>(
    id: string,
    change: (draft: RoomConfig) => T | Promise<T>,
  ): Promise<T> {
    const folder = this.getRoom(id).folderPath;
    const path = await this.roomPath(folder);
    const key = folderKey(folder);
    return withFileLock(path, async () => {
      const current = this.getRoom(id);
      const raw = await readOptional(path);
      if (raw === undefined || raw !== this.diskVersions.get(key)) {
        const error = new ConflictException(
          '磁盘上的配置已更改或丢失，请在“工作室恢复”中重新加载或恢复备份。',
        );
        this.report(folder, '未覆盖配置', error);
        throw error;
      }
      await this.history.remember(current);
      const draft = structuredClone(current);
      const result = await change(draft);
      draft.updatedAt = new Date().toISOString();
      await this.writeConfig(draft, path);
      return result;
    });
  }

  /** Return only recovery metadata; raw MCP credentials never enter the version list. */
  async listRoomRecovery(): Promise<RoomRecoveryEntry[]> {
    const rooms = new Map(
      this.listRooms().map((room) => [folderKey(room.folderPath), room]),
    );
    const entries: RoomRecoveryEntry[] = [];
    for (const [key, folderPath] of this.folders) {
      const room = rooms.get(key);
      const backups = await this.history.list(folderPath).catch((error) => {
        this.report(folderPath, '无法读取备份列表', error);
        return [];
      });
      entries.push({
        key,
        folderPath,
        roomId: room?.id,
        name: room?.name ?? backups[0]?.name,
        issue: this.issues.get(key),
        removed: this.removed.has(key),
        backups,
      });
    }
    return entries;
  }

  private knownFolder(key: string): string {
    const folderPath = this.folders.get(key);
    if (!folderPath) throw new NotFoundException('工作室恢复记录不存在。');
    return folderPath;
  }

  private async reopen(folder: string): Promise<RoomConfig> {
    // Reopening is how users repair a workspace, so provider configs are always rewritten.
    this.syncedConfigSignatures.delete(folderKey(folder));
    try {
      return await this.loadRoomFromDisk(folder, true);
    } finally {
      await this.saveLegacyMirror();
    }
  }

  retryRoom(key: string): Promise<RoomConfig> {
    return this.reopen(this.knownFolder(key));
  }

  private async backupSource(
    folder: string,
    raw: string,
    expectedId: string,
  ): Promise<void> {
    let source: RoomConfig;
    try {
      source = parseRoom(raw, folder);
    } catch {
      return this.history.keepDamaged(folder, raw);
    }
    if (source.id !== expectedId)
      throw new ConflictException('当前目录已有其他工作室，不能覆盖。');
    await this.history.remember(source);
  }

  /** Restore configuration only. Never create a missing project or rewind its files or memory. */
  async restoreRoom(key: string, backupId: string): Promise<RoomConfig> {
    const folder = this.knownFolder(key);
    if (!(await stat(folder).catch(() => undefined))?.isDirectory()) {
      throw new BadRequestException('请先重新连接工作室所在的目录。');
    }
    const path = await this.roomPath(folder);
    const room = await withFileLock(path, async () => {
      const backup = await this.history.read(folder, backupId);
      this.assertIdentity(backup);
      this.assertIdle(backup.id);
      const raw = await readOptional(path);
      if (raw !== undefined) await this.backupSource(folder, raw, backup.id);
      await this.writeConfig(backup, path);
      return backup;
    });
    await this.saveLegacyMirror();
    return room;
  }

  /**
   * Drops skill entries whose ids are not a single safe path segment. Ids from `room.json` are
   * later joined into filesystem paths (including a recursive delete), and the file travels with
   * the project folder, so it is treated as untrusted input.
   */
  private sanitizeLoadedRoom(room: RoomConfig): RoomConfig {
    const skills = Array.isArray(room.skills) ? room.skills : [];
    room.skills = skills.filter((s) => {
      const ok = Boolean(s) && isSafeSkillId(s.id);
      if (!ok) {
        this.logger.warn(
          `Ignoring skill with unsafe id ${JSON.stringify(s?.id)} in ${room.folderPath}`,
        );
      }
      return ok;
    });
    room.mcpServers = Array.isArray(room.mcpServers) ? room.mcpServers : [];
    room.agents = Array.isArray(room.agents) ? room.agents : [];
    for (const agent of room.agents) {
      agent.skills = Array.isArray(agent.skills)
        ? agent.skills.filter((id) => isSafeSkillId(id))
        : [];
      agent.mcpServers = Array.isArray(agent.mcpServers)
        ? agent.mcpServers
        : [];
    }
    return room;
  }

  private assertSkillIdList(skills: unknown): string[] {
    if (skills === undefined || skills === null) return [];
    if (!Array.isArray(skills) || !skills.every((id) => isSafeSkillId(id))) {
      throw new BadRequestException('skills must be a list of valid skill ids');
    }
    return skills as string[];
  }

  /**
   * Validates a user MCP server before it reaches `.codex/config.toml` and `.agents/mcp_config.json`:
   * name pattern, reserved orchestrator name, TOML section-key collisions with other servers,
   * transport, string-only args, and env keys usable as TOML bare keys / environment names.
   */
  private normalizeMcpServer(
    room: RoomConfig,
    config: McpServerInput,
  ): McpServerConfig {
    const name = trimmedString(config?.name);
    if (!name) {
      throw new BadRequestException('MCP server name is required');
    }
    if (!MCP_SERVER_NAME_PATTERN.test(name)) {
      throw new BadRequestException(
        'MCP server name may only contain letters, digits, ".", "_" and "-" (max 64 chars)',
      );
    }
    if (isReservedMcpServerName(name)) {
      throw new BadRequestException(`MCP server name "${name}" is reserved`);
    }
    const sectionKey = toMcpTomlSectionKey(name);
    const clash = room.mcpServers.find(
      (s) => s.name !== name && toMcpTomlSectionKey(s.name) === sectionKey,
    );
    if (clash) {
      throw new BadRequestException(
        `MCP server name "${name}" conflicts with existing server "${clash.name}" (both map to config key "${sectionKey}")`,
      );
    }
    if (!(MCP_TRANSPORTS as readonly string[]).includes(config.transport)) {
      throw new BadRequestException(
        `transport must be one of: ${MCP_TRANSPORTS.join(', ')}`,
      );
    }
    if (config.command !== undefined && typeof config.command !== 'string') {
      throw new BadRequestException('command must be a string');
    }
    if (
      config.args !== undefined &&
      (!Array.isArray(config.args) ||
        !config.args.every((a) => typeof a === 'string'))
    ) {
      throw new BadRequestException('args must be an array of strings');
    }
    const url = trimmedString(config.url);
    if (config.url !== undefined && typeof config.url !== 'string') {
      throw new BadRequestException('url must be a string');
    }
    if (config.transport !== 'stdio' && !/^https?:\/\//i.test(url)) {
      throw new BadRequestException(
        'http/sse MCP servers require an http(s) url',
      );
    }
    let env: Record<string, string> | undefined;
    if (config.env !== undefined && config.env !== null) {
      if (typeof config.env !== 'object' || Array.isArray(config.env)) {
        throw new BadRequestException('env must be an object of string values');
      }
      env = {};
      for (const [key, value] of Object.entries(config.env)) {
        if (!MCP_ENV_KEY_PATTERN.test(key)) {
          throw new BadRequestException(
            `Invalid env variable name "${key}": use letters, digits and "_" and do not start with a digit`,
          );
        }
        if (typeof value !== 'string') {
          throw new BadRequestException(
            `env value for "${key}" must be a string`,
          );
        }
        env[key] = value;
      }
    }
    if (config.enabled !== undefined && typeof config.enabled !== 'boolean') {
      throw new BadRequestException('enabled must be a boolean');
    }

    return {
      name,
      transport: config.transport,
      ...(config.command !== undefined ? { command: config.command } : {}),
      ...(config.args !== undefined ? { args: config.args } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(config.url !== undefined ? { url } : {}),
      enabled: config.enabled ?? true,
    };
  }

  /** Fields read by `ConfigSyncService`; changes elsewhere (theme, prompts, avatars) skip the re-sync. */
  private buildConfigSignature(room: RoomConfig): string {
    return JSON.stringify([
      process.env.AGENT_OFFICE_SERVER_URL ?? process.env.PORT ?? '',
      room.id,
      room.folderPath,
      room.name,
      room.description ?? '',
      room.previewUrl ?? '',
      room.leadAgentId,
      room.agents.map((a) => [
        a.id,
        a.name,
        a.title,
        a.provider,
        a.model ?? '',
        a.instructions,
        a.skills,
        a.mcpServers,
      ]),
      room.mcpServers,
      room.skills,
    ]);
  }
}
