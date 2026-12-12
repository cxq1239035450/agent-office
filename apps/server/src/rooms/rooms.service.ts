import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import type {
  AgentProfile,
  FileContentPreview,
  McpServerConfig,
  RoomConfig,
  SkillAssignment,
} from '@agent-office/shared';
import { MemoryService } from '../memory/memory.service';
import {
  assertPathInsideRoot,
  atomicWriteFile,
  readBoundedTextFile,
  sanitizeCliIdentifier,
  withFileLock,
} from '../common/fs-safety';
import { RuntimeService } from '../runtime/runtime.service';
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
  STANDALONE_SITE_ROOM_ID,
  STANDALONE_SITE_SKILL_IDS,
} from './presets/standalone-site.preset';

export interface FileEntry {
  name: string;
  type: 'file' | 'dir';
  path: string;
}

interface RegistryFile {
  roomFolders: string[];
}

/** MCP server as submitted by clients; `enabled` defaults to true. */
export type McpServerInput = Omit<McpServerConfig, 'enabled'> & { enabled?: boolean };

/** Trims string input; anything else (missing field, number, object) becomes ''. */
function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Owns the in-memory room registry and every room mutation. The canonical room config lives in
 * `<folder>/.agent-office/room.json` (written under `withFileLock` + `atomicWriteFile`); SQLite only
 * maps room ids to folders. Methods are also called directly by tests with plain objects, so input
 * guards live here in addition to the controller's `ValidationPipe` DTOs.
 *
 * Managed provider configs (`.codex/config.toml`, `.agents/mcp_config.json`, `.agent-office/AGENTS.md`)
 * are re-synced only when a field that feeds them changes, tracked per room by a signature.
 */
@Injectable()
export class RoomsService implements OnModuleInit {
  private readonly rooms = new Map<string, RoomConfig>();
  private readonly legacyRegistryPath: string;
  private readonly memory: MemoryService;
  private readonly syncedConfigSignatures = new Map<string, string>();

  constructor(
    private readonly configSync: ConfigSyncService,
    private readonly stateStore: StateStoreService,
    @Optional() memoryService?: MemoryService,
    @Optional() private readonly runtime?: RuntimeService,
  ) {
    this.memory = memoryService ?? new MemoryService();
    this.legacyRegistryPath = join(this.stateStore.dataDir, 'rooms-registry.json');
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

  async createRoom(dto: CreateRoomDto): Promise<RoomConfig> {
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
    const metaDir = join(absPath, '.agent-office');
    await mkdir(metaDir, { recursive: true });

    // If this folder already has a room.json, load and register it instead of overwriting
    try {
      const existing = await this.loadRoomFromDisk(absPath);
      this.stateStore.upsertRegisteredRoom(existing.id, existing.folderPath);
      await this.saveLegacyMirror();
      return existing;
    } catch {
      // Fresh room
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
          model: leadModel,
          instructions:
            '你是当前工作目录的常驻轻量主管（Thin Router）。优先理解全局意图、拆解任务并通过 Orchestrator MCP（delegate_task）异步并行派发给房间内的专员（Worker），派发后立即调用 wait_for_tasks 挂起等待全部专员完成通知并一次性汇总验收（按需用 recall_task_log 查阅日志），并将探明的关键架构事实通过 record_memory 沉淀到团队长期记忆。',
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

    await this.persistRoom(room);
    this.rooms.set(room.id, room);
    this.stateStore.upsertRegisteredRoom(room.id, room.folderPath);
    await this.saveLegacyMirror();
    return room;
  }

  async updateRoom(roomId: string, dto: UpdateRoomDto): Promise<RoomConfig> {
    const room = this.getRoom(roomId);
    if (typeof dto.name === 'string') room.name = dto.name.trim() || room.name;
    if (typeof dto.description === 'string') room.description = dto.description;
    if (typeof dto.previewUrl === 'string') {
      room.previewUrl = dto.previewUrl.trim() || undefined;
    }
    if (dto.quickPrompts !== undefined) {
      room.quickPrompts = dto.quickPrompts;
    }
    if (dto.theme !== undefined) room.theme = dto.theme;
    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return room;
  }

  /**
   * Unregisters a room after stopping its queued and running tasks, so no CLI process keeps
   * writing into a folder the office no longer tracks. Folder contents are left untouched.
   */
  async removeRoom(roomId: string): Promise<{ removed: boolean }> {
    const room = this.getRoom(roomId);
    await this.runtime?.stopRoomTasks(roomId);
    this.rooms.delete(roomId);
    this.syncedConfigSignatures.delete(roomId);
    this.memory.invalidateRoomMemoryCache(room);
    this.stateStore.removeRegisteredRoom(roomId);
    await this.saveLegacyMirror();
    return { removed: true };
  }
  async listRoomFiles(roomId: string, subPath = ''): Promise<FileEntry[]> {
    const room = this.getRoom(roomId);
    const targetDir = await assertPathInsideRoot(room.folderPath, subPath || '.');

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
    if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example')) {
      return {
        path: cleaned,
        size: 0,
        truncated: false,
        content: '# 安全保护提示\n出于密钥安全考虑，已屏蔽 .env 敏感环境变量文件的明文预览。',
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

  async addAgent(roomId: string, dto: AddAgentDto): Promise<AgentProfile> {
    const room = this.getRoom(roomId);
    const name = trimmedString(dto?.name);
    if (!name) {
      throw new BadRequestException('Agent name is required');
    }
    if (!isCliProvider(dto.provider)) {
      throw new BadRequestException(
        `provider must be one of: ${CLI_PROVIDERS.join(', ')}`,
      );
    }
    const agent: AgentProfile = {
      id: randomUUID().slice(0, 8),
      name,
      title: trimmedString(dto.title) || 'Worker',
      roleType: 'worker',
      provider: dto.provider,
      model: sanitizeCliIdentifier(trimmedString(dto.model) || undefined, 'model'),
      instructions: trimmedString(dto.instructions),
      skills: this.assertSkillIdList(dto.skills),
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
    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return agent;
  }

  async updateAgent(
    roomId: string,
    agentId: string,
    dto: UpdateAgentDto,
  ): Promise<AgentProfile> {
    const room = this.getRoom(roomId);
    const agent = room.agents.find((a) => a.id === agentId);
    if (!agent) {
      throw new NotFoundException(`Agent ${agentId} not found`);
    }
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

    if (typeof dto.name === 'string') agent.name = dto.name.trim() || agent.name;
    if (typeof dto.title === 'string') agent.title = dto.title.trim() || agent.title;
    if (dto.provider !== undefined) {
      if (dto.provider !== agent.provider && dto.model === undefined) {
        agent.model = undefined;
      }
      agent.provider = dto.provider;
    }
    if (dto.model !== undefined) {
      agent.model = nextModel;
    }
    if (typeof dto.instructions === 'string') agent.instructions = dto.instructions;
    if (typeof dto.sprite === 'string') agent.avatar.sprite = dto.sprite;
    if (nextSkills !== undefined) agent.skills = nextSkills;
    if (dto.mcpServers !== undefined) agent.mcpServers = dto.mcpServers;

    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return agent;
  }

  async removeAgent(
    roomId: string,
    agentId: string,
  ): Promise<{ removed: boolean }> {
    const room = this.getRoom(roomId);
    if (agentId === room.leadAgentId) {
      throw new BadRequestException('Cannot delete the room lead agent');
    }
    const idx = room.agents.findIndex((a) => a.id === agentId);
    if (idx === -1) {
      throw new NotFoundException(`Agent ${agentId} not found`);
    }
    room.agents.splice(idx, 1);
    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return { removed: true };
  }

  async upsertSkill(
    roomId: string,
    dto: UpsertSkillDto,
  ): Promise<SkillAssignment> {
    const room = this.getRoom(roomId);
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

    const skillsRoot = join(room.folderPath, '.agents', 'skills');
    await assertPathInsideRoot(skillsRoot, safeId);
    const skillDir = join(skillsRoot, safeId);
    await mkdir(skillDir, { recursive: true });
    const skillFile = join(skillDir, 'SKILL.md');

    // Front-matter is line based, so a multi-line description would inject extra YAML keys.
    const description =
      trimmedString(dto.description).replace(/\s+/g, ' ') || safeId;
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

    await writeFile(skillFile, markdown, 'utf-8');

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

    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return room.skills.find((s) => s.id === safeId)!;
  }

  async toggleSkill(
    roomId: string,
    skillId: string,
    enabled: boolean,
  ): Promise<SkillAssignment> {
    const room = this.getRoom(roomId);
    if (typeof enabled !== 'boolean') {
      throw new BadRequestException('enabled must be a boolean');
    }
    const skill = room.skills.find((s) => s.id === skillId);
    if (!skill) {
      throw new NotFoundException(`Skill ${skillId} not found`);
    }
    skill.enabled = enabled;
    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return skill;
  }

  /**
   * Removes a skill and its room-local folder `<room>/.agents/skills/<id>`. The id is re-validated
   * and the folder is resolved with `assertPathInsideRoot`, so a tampered `room.json` cannot turn
   * this recursive delete into a traversal. A skill folder that is a link leaving the workspace is
   * unregistered without deleting its target.
   */
  async removeSkill(
    roomId: string,
    skillId: string,
  ): Promise<{ removed: boolean }> {
    const room = this.getRoom(roomId);
    if (!isSafeSkillId(skillId)) {
      throw new BadRequestException('Invalid skill id');
    }
    const idx = room.skills.findIndex((s) => s.id === skillId);
    if (idx === -1) {
      throw new NotFoundException(`Skill ${skillId} not found`);
    }
    const skillsRoot = join(room.folderPath, '.agents', 'skills');
    let skillDir: string | undefined;
    try {
      skillDir = await assertPathInsideRoot(skillsRoot, skillId);
    } catch {
      skillDir = undefined;
    }

    room.skills.splice(idx, 1);
    for (const agent of room.agents) {
      agent.skills = agent.skills.filter((s) => s !== skillId);
    }
    if (skillDir) {
      await rm(skillDir, { recursive: true, force: true });
    }
    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return { removed: true };
  }

  async upsertMcpServer(
    roomId: string,
    config: McpServerInput,
  ): Promise<McpServerConfig> {
    const room = this.getRoom(roomId);
    const normalized = this.normalizeMcpServer(room, config);

    const idx = room.mcpServers.findIndex((s) => s.name === normalized.name);
    if (idx >= 0) {
      room.mcpServers[idx] = normalized;
    } else {
      room.mcpServers.push(normalized);
    }

    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return normalized;
  }

  async toggleMcpServer(
    roomId: string,
    serverName: string,
    enabled: boolean,
  ): Promise<McpServerConfig> {
    const room = this.getRoom(roomId);
    if (typeof enabled !== 'boolean') {
      throw new BadRequestException('enabled must be a boolean');
    }
    const srv = room.mcpServers.find((s) => s.name === serverName);
    if (!srv) {
      throw new NotFoundException(`MCP server ${serverName} not found`);
    }
    srv.enabled = enabled;
    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return srv;
  }

  async removeMcpServer(
    roomId: string,
    serverName: string,
  ): Promise<{ removed: boolean }> {
    const room = this.getRoom(roomId);
    const idx = room.mcpServers.findIndex((s) => s.name === serverName);
    if (idx === -1) {
      throw new NotFoundException(`MCP server ${serverName} not found`);
    }
    room.mcpServers.splice(idx, 1);
    for (const agent of room.agents) {
      agent.mcpServers = agent.mcpServers.filter((m) => m !== serverName);
    }
    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return { removed: true };
  }

  async loadRoomFromDisk(folderPath: string): Promise<RoomConfig> {
    const absPath = resolve(folderPath);
    const raw = await readFile(join(absPath, '.agent-office', 'room.json'), 'utf-8');
    const room = this.sanitizeLoadedRoom(JSON.parse(raw) as RoomConfig);
    await this.memory.ensureRoomMemoryInitialized(room);
    this.rooms.set(room.id, room);
    return room;
  }

  /**
   * Creates or updates the pre-configured Standalone Website Growth & Optimization Studio
   * (roster and prompts in `presets/standalone-site.preset.ts`) for an existing project folder.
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

    // Reuse existing room id if this folder is already registered
    const existingForFolder = Array.from(this.rooms.values()).find(
      (r) => resolve(r.folderPath).toLowerCase() === folderPath.toLowerCase(),
    );

    const room: RoomConfig = {
      id: existingForFolder?.id ?? STANDALONE_SITE_ROOM_ID,
      name: roomName,
      folderPath,
      description: STANDALONE_SITE_DESCRIPTION,
      previewUrl,
      quickPrompts: buildStandaloneSiteQuickPrompts(previewUrl),
      theme: 'studio',
      leadAgentId: 'lead',
      agents: buildStandaloneSiteAgents(previewUrl, discoveredSkills),
      mcpServers: existingForFolder?.mcpServers ?? [],
      skills: discoveredSkills,
      createdAt: existingForFolder?.createdAt ?? now,
      updatedAt: now,
    };

    await this.persistRoom(room);
    await this.memory.ensureRoomMemoryInitialized(room, {
      sharedMemory: buildStandaloneSiteSharedMemory(roomName, folderPath, previewUrl),
      overwrite: dto?.overwriteMemory ?? !existingForFolder,
    });

    this.rooms.set(room.id, room);
    this.stateStore.upsertRegisteredRoom(room.id, room.folderPath);
    await this.saveLegacyMirror();
    return room;
  }

  private async loadRegistry(): Promise<void> {
    const sqliteFolders = this.stateStore.listRegisteredFolders();
    const folderSet = new Set<string>(sqliteFolders);

    // Seamless migration from legacy rooms-registry.json if present
    try {
      const raw = await readFile(this.legacyRegistryPath, 'utf-8');
      const data = JSON.parse(raw) as RegistryFile;
      for (const f of data.roomFolders ?? []) {
        folderSet.add(f);
      }
    } catch {
      // Legacy file may not exist
    }

    for (const folder of folderSet) {
      try {
        const room = await this.loadRoomFromDisk(folder);
        this.stateStore.upsertRegisteredRoom(room.id, room.folderPath);
      } catch {
        // Skip missing or deleted folders gracefully
      }
    }

    const initMarker = join(this.stateStore.dataDir, '.initialized-v1');
    if (this.rooms.size === 0 && !existsSync(initMarker)) {
      await this.seedDefaultWorkspaces();
      await writeFile(initMarker, new Date().toISOString(), 'utf-8');
    }
  }

  /**
   * Clears existing registered rooms and seeds clean, structured starter workspaces.
   * Running work in every room is stopped first so no task outlives the records being cleared.
   */
  async resetToDefaultWorkspaces(): Promise<RoomConfig[]> {
    const previous = this.listRooms();
    if (this.runtime) {
      await Promise.all(previous.map((r) => this.runtime!.stopRoomTasks(r.id)));
    }
    for (const room of previous) {
      this.memory.invalidateRoomMemoryCache(room);
    }
    this.rooms.clear();
    this.syncedConfigSignatures.clear();
    this.stateStore.clearAllData();
    await rm(this.legacyRegistryPath, { force: true });
    const seeded = await this.seedDefaultWorkspaces();
    const initMarker = join(this.stateStore.dataDir, '.initialized-v1');
    await writeFile(initMarker, new Date().toISOString(), 'utf-8');
    return seeded;
  }

  private async seedDefaultWorkspaces(): Promise<RoomConfig[]> {
    const baseDir = join(this.stateStore.dataDir, 'workspaces');
    await mkdir(baseDir, { recursive: true });

    const createdRooms: RoomConfig[] = [];
    for (const bp of DEFAULT_WORKSPACE_BLUEPRINTS) {
      const folderPath = resolve(baseDir, bp.slug);
      await mkdir(folderPath, { recursive: true });
      const room = buildBlueprintRoom(bp, folderPath);

      await this.persistRoom(room);
      this.rooms.set(room.id, room);
      this.stateStore.upsertRegisteredRoom(room.id, room.folderPath);
      createdRooms.push(room);
    }

    await this.saveLegacyMirror();
    return createdRooms;
  }
  private async saveLegacyMirror(): Promise<void> {
    await mkdir(this.stateStore.dataDir, { recursive: true });
    const payload: RegistryFile = {
      roomFolders: Array.from(this.rooms.values()).map((r) => r.folderPath),
    };
    await writeFile(
      this.legacyRegistryPath,
      JSON.stringify(payload, null, 2),
      'utf-8',
    );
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
        console.warn(
          `[rooms] Ignoring skill with unsafe id ${JSON.stringify(s?.id)} in ${room.folderPath}`,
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
      agent.mcpServers = Array.isArray(agent.mcpServers) ? agent.mcpServers : [];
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
      (!Array.isArray(config.args) || !config.args.every((a) => typeof a === 'string'))
    ) {
      throw new BadRequestException('args must be an array of strings');
    }
    const url = trimmedString(config.url);
    if (config.url !== undefined && typeof config.url !== 'string') {
      throw new BadRequestException('url must be a string');
    }
    if (config.transport !== 'stdio' && !/^https?:\/\//i.test(url)) {
      throw new BadRequestException('http/sse MCP servers require an http(s) url');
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
          throw new BadRequestException(`env value for "${key}" must be a string`);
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

  private async persistRoom(room: RoomConfig): Promise<void> {
    const metaDir = join(room.folderPath, '.agent-office');
    await mkdir(metaDir, { recursive: true });
    await atomicWriteFile(
      join(metaDir, '.gitignore'),
      '# Ephemeral Super-Agent runtime artifacts\nruns/\nworktrees/\nbackups/\n',
    );
    const roomJsonPath = join(metaDir, 'room.json');
    await withFileLock(roomJsonPath, async () => {
      await atomicWriteFile(roomJsonPath, JSON.stringify(room, null, 2));
    });
    // Cheap when nothing changed: MemoryService only initializes agents it has not seen yet.
    await this.memory.ensureRoomMemoryInitialized(room);
    const signature = this.buildConfigSignature(room);
    if (this.syncedConfigSignatures.get(room.id) === signature) return;
    await this.configSync.syncRoom(room);
    this.syncedConfigSignatures.set(room.id, signature);
  }
}
