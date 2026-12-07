import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import type {
  AgentProfile,
  CliProvider,
  FileContentPreview,
  McpServerConfig,
  QuickPromptPreset,
  RoomConfig,
  SkillAssignment,
} from '@agent-office/shared';
import { MemoryService } from '../memory/memory.service';
import {
  assertPathInsideRoot,
  atomicWriteFile,
  readBoundedTextFile,
  withFileLock,
} from '../common/fs-safety';
import { ConfigSyncService } from '../sync/config-sync.service';
import { StateStoreService } from '../store/state-store.service';

export interface CreateRoomDto {
  name: string;
  folderPath: string;
  description?: string;
  previewUrl?: string;
  quickPrompts?: QuickPromptPreset[];
  leadProvider?: CliProvider;
  leadModel?: string;
  theme?: RoomConfig['theme'];
}

export interface UpdateRoomDto {
  name?: string;
  description?: string;
  previewUrl?: string;
  quickPrompts?: QuickPromptPreset[];
  theme?: RoomConfig['theme'];
}

export interface CreateStandaloneStudioDto {
  name?: string;
  folderPath?: string;
  previewUrl?: string;
  overwriteMemory?: boolean;
}

export interface AddAgentDto {
  name: string;
  title: string;
  provider: CliProvider;
  model?: string;
  instructions: string;
  sprite?: string;
  skills?: string[];
  mcpServers?: string[];
}

export interface UpdateAgentDto {
  name?: string;
  title?: string;
  provider?: CliProvider;
  model?: string;
  instructions?: string;
  sprite?: string;
  skills?: string[];
  mcpServers?: string[];
}

export interface UpsertSkillDto {
  id: string;
  description?: string;
  content: string;
  enabled?: boolean;
}

export interface FileEntry {
  name: string;
  type: 'file' | 'dir';
  path: string;
}

interface RegistryFile {
  roomFolders: string[];
}

function assertProvider(value: unknown): asserts value is CliProvider {
  if (value !== 'codex' && value !== 'antigravity' && value !== 'factory') {
    throw new BadRequestException('provider must be codex, antigravity or factory');
  }
}

@Injectable()
export class RoomsService implements OnModuleInit {
  private readonly logger = new Logger(RoomsService.name);
  private readonly rooms = new Map<string, RoomConfig>();
  private readonly legacyRegistryPath: string;
  private readonly memory: MemoryService;

  constructor(
    private readonly configSync: ConfigSyncService,
    private readonly stateStore: StateStoreService,
    @Optional() memoryService?: MemoryService,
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
    if (dto.leadProvider !== undefined) assertProvider(dto.leadProvider);
    if (!dto.name?.trim() || !dto.folderPath?.trim()) {
      throw new BadRequestException('name and folderPath are required');
    }
    const absPath = resolve(dto.folderPath.trim());
    const metaDir = join(absPath, '.agent-office');
    await mkdir(metaDir, { recursive: true });

    // If this folder already has a room.json, load and register it instead of overwriting
    try {
      const existing = await this.loadRoomFromDisk(absPath);
      await this.configSync.syncRoom(existing);
      this.stateStore.upsertRegisteredRoom(existing.id, existing.folderPath);
      await this.saveLegacyMirror();
      this.stateStore.notifyStateChange();
      return existing;
    } catch {
      // Fresh room
    }

    const now = new Date().toISOString();
    const leadId = 'lead';
    const room: RoomConfig = {
      id: randomUUID(),
      name: dto.name.trim(),
      folderPath: absPath,
      description: dto.description?.trim() || '',
      previewUrl: dto.previewUrl?.trim() || undefined,
      quickPrompts: dto.quickPrompts,
      theme: dto.theme ?? 'modern',
      leadAgentId: leadId,
      agents: [
        {
          id: leadId,
          name: '主管',
          title: `${dto.name.trim()}主管`,
          roleType: 'lead',
          provider: dto.leadProvider ?? 'antigravity',
          model: dto.leadModel?.trim() || undefined,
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

    this.rooms.set(room.id, room);
    await this.persistRoom(room);
    this.stateStore.upsertRegisteredRoom(room.id, room.folderPath);
    await this.saveLegacyMirror();
    return room;
  }

  async updateRoom(roomId: string, dto: UpdateRoomDto): Promise<RoomConfig> {
    const room = this.getRoom(roomId);
    if (dto.name !== undefined) room.name = dto.name.trim() || room.name;
    if (dto.description !== undefined) room.description = dto.description;
    if (dto.previewUrl !== undefined) {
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

  async removeRoom(roomId: string): Promise<{ removed: boolean }> {
    const existed = this.rooms.delete(roomId);
    if (!existed) {
      throw new NotFoundException(`Room ${roomId} not found`);
    }
    this.stateStore.removeRegisteredRoom(roomId);
    await this.saveLegacyMirror();
    this.stateStore.notifyStateChange();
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
    assertProvider(dto.provider);
    const room = this.getRoom(roomId);
    const agent: AgentProfile = {
      id: randomUUID().slice(0, 8),
      name: dto.name.trim(),
      title: dto.title.trim() || 'Worker',
      roleType: 'worker',
      provider: dto.provider,
      model: dto.model?.trim() || undefined,
      instructions: dto.instructions.trim(),
      skills: dto.skills ?? [],
      mcpServers: dto.mcpServers ?? [],
      avatar: {
        sprite:
          dto.sprite?.trim() ||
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
    if (dto.provider !== undefined) assertProvider(dto.provider);
    const room = this.getRoom(roomId);
    const agent = room.agents.find((a) => a.id === agentId);
    if (!agent) {
      throw new NotFoundException(`Agent ${agentId} not found`);
    }
    if (dto.name !== undefined) agent.name = dto.name.trim() || agent.name;
    if (dto.title !== undefined) agent.title = dto.title.trim() || agent.title;
    if (dto.provider !== undefined) {
      if (dto.provider !== agent.provider) {
        this.stateStore.clearAgentSession(roomId, agentId);
        if (dto.model === undefined) agent.model = undefined;
      }
      agent.provider = dto.provider;
    }
    if (dto.model !== undefined) {
      agent.model = dto.model.trim() || undefined;
    }
    if (dto.instructions !== undefined) agent.instructions = dto.instructions;
    if (dto.sprite !== undefined) agent.avatar.sprite = dto.sprite;
    if (dto.skills !== undefined) agent.skills = dto.skills;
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
    const safeId = dto.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
    if (!safeId) {
      throw new BadRequestException('Valid skill id is required');
    }

    const skillDir = join(room.folderPath, '.agents', 'skills', safeId);
    await mkdir(skillDir, { recursive: true });
    const skillFile = join(skillDir, 'SKILL.md');

    const markdown = dto.content.startsWith('---')
      ? dto.content
      : [
          '---',
          `name: ${safeId}`,
          `description: ${dto.description?.trim() || safeId}`,
          '---',
          '',
          dto.content,
          '',
        ].join('\n');

    await writeFile(skillFile, markdown, 'utf-8');

    const existing = room.skills.find((s) => s.id === safeId);
    if (existing) {
      existing.path = skillFile;
      if (dto.enabled !== undefined) existing.enabled = dto.enabled;
    } else {
      room.skills.push({
        id: safeId,
        path: skillFile,
        enabled: dto.enabled ?? true,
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
    const skill = room.skills.find((s) => s.id === skillId);
    if (!skill) {
      throw new NotFoundException(`Skill ${skillId} not found`);
    }
    skill.enabled = enabled;
    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return skill;
  }

  async removeSkill(
    roomId: string,
    skillId: string,
  ): Promise<{ removed: boolean }> {
    const room = this.getRoom(roomId);
    const idx = room.skills.findIndex((s) => s.id === skillId);
    if (idx === -1) {
      throw new NotFoundException(`Skill ${skillId} not found`);
    }
    room.skills.splice(idx, 1);
    for (const agent of room.agents) {
      agent.skills = agent.skills.filter((s) => s !== skillId);
    }
    const skillDir = join(room.folderPath, '.agents', 'skills', skillId);
    await rm(skillDir, { recursive: true, force: true });
    room.updatedAt = new Date().toISOString();
    await this.persistRoom(room);
    return { removed: true };
  }

  async upsertMcpServer(
    roomId: string,
    config: McpServerConfig,
  ): Promise<McpServerConfig> {
    const room = this.getRoom(roomId);
    const name = config.name.trim();
    if (!name) {
      throw new BadRequestException('MCP server name is required');
    }

    const normalized: McpServerConfig = {
      ...config,
      name,
      enabled: config.enabled ?? true,
    };

    const idx = room.mcpServers.findIndex((s) => s.name === name);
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
    const roomPath = join(absPath, '.agent-office', 'room.json');
    const room = await withFileLock(roomPath, async () => {
      const raw = await readFile(roomPath, 'utf-8');
      const config = JSON.parse(raw) as RoomConfig;
      // Preserve people, memory and task history when retiring the remote engine.
      // A Mastra Agent ID/session is not a Factory model/session and cannot be reused.
      const migrated = config.agents.filter(agent => String(agent.provider) === 'mastra');
      if (migrated.length) {
        for (const agent of migrated) {
          agent.provider = 'factory';
          delete agent.model;
          this.stateStore.clearAgentSession(config.id, agent.id);
        }
        config.updatedAt = new Date().toISOString();
        try {
          const backup = roomPath + '.before-factory.json';
          await writeFile(backup, raw, { encoding: 'utf-8', flag: 'wx' }).catch(error => {
            if (error.code !== 'EEXIST') throw error;
          });
          await atomicWriteFile(roomPath, JSON.stringify(config, null, 2));
        } catch (error) {
          // A readable workspace must not disappear merely because migration
          // cannot be persisted. Keep the safe mapping and retry next load.
          this.logger.warn(`Factory 配置迁移尚未保存，工作室仍保留：${roomPath} (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      return config;
    });
    await this.memory.ensureRoomMemoryInitialized(room);
    this.rooms.set(room.id, room);
    return room;
  }

  /**
   * Creates or updates a pre-configured Standalone Website Growth & Optimization Studio
   * with 6 specialized roles, domain skills, quick action presets, and seeded folder memory.
   */
  async createStandaloneSiteStudio(
    dto?: CreateStandaloneStudioDto,
  ): Promise<RoomConfig> {
    const folderPath = resolve(
      dto?.folderPath?.trim() || 'd:\\code\\chenglinautomation',
    );
    if (!existsSync(folderPath)) {
      throw new BadRequestException(`目标独立站文件夹不存在: ${folderPath}`);
    }
    const previewUrl =
      dto?.previewUrl?.trim() || 'http://127.0.0.1:3002/zh';
    const roomName = dto?.name?.trim() || '独立站增长与优化室';
    const now = new Date().toISOString();

    // Discover shared workspace skills in parent .agents/skills (e.g. d:\code\.agents\skills)
    const discoveredSkills: SkillAssignment[] = [];
    for (const skillId of ['google-search-ai-inclusion', 'web-design-guidelines']) {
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

    const quickPrompts: QuickPromptPreset[] = [
      {
        id: 'audit-all-zh',
        label: '🚀 /zh 全站体验与SEO体检',
        target: 'lead',
        prompt: `请针对当前独立站（预览地址 ${previewUrl}）组织一次并行联合诊断：安排 SEO 专员排查 /zh 多语言 hreflang、canonical、结构化数据与 AI 收录就绪度；视觉转化专员审查首屏价值主张与询盘漏斗；巡检专员核查核心页面可用性。汇总高优修复清单并将探明的关键路径写入公共记忆 shared.md。`,
      },
      {
        id: 'cro-inquiry-funnel',
        label: '📋 询盘转化漏斗优化',
        target: 'lead',
        prompt: `请拆解审查 ${previewUrl} 从首屏 Hero、产品目录/详情页到询盘表单提交的完整 B2B 转化链路，定位信任感不足或交互繁琐的环节，并安排对应专员输出可落地的改进方案。`,
      },
      {
        id: 'seo-geo-check',
        label: '🔍 审计 Hreflang 与 AI 收录',
        target: 'seo-geo',
        prompt: `请遵循 google-search-ai-inclusion 规范，全面检查本项目的 /zh 与多语种 metadata、canonical、hreflang、sitemap、robots.txt、llms.txt 与 Product/FAQ JSON-LD 结构化数据，输出精确到文件的优化报告并沉淀基线到你的长期记忆。`,
      },
      {
        id: 'ui-cro-review',
        label: '🎨 首屏视觉与响应式走查',
        target: 'cro-ui',
        prompt: `请依据 web-design-guidelines 走查 ${previewUrl} 首屏视觉层级、B2B 参数表格可读性、悬浮联系窗与移动端断点表现，列出具体样式与组件改进点。`,
      },
      {
        id: 'perf-lcp-check',
        label: '⚡ Next.js 首屏 LCP 性能优化',
        target: 'perf-eng',
        prompt: `请排查本项目 Next.js 首屏 Server/Client 组件边界、大图 WebP/尺寸加载策略与潜在 CLS 抖动源，给出最小化高性能改造补丁并通过类型检查验证。`,
      },
      {
        id: 'distill-memory',
        label: '🧠 复盘并进化团队记忆',
        target: 'lead',
        prompt: `请回顾近期团队任务成果与踩坑记录，将最新确认的路由/集合架构整理进 shared.md，并补充一条能提升后续团队协作效率的规则到你的 playbook.md。`,
      },
    ];

    // Reuse existing room id if this folder is already registered
    const existingForFolder = Array.from(this.rooms.values()).find(
      (r) => resolve(r.folderPath).toLowerCase() === folderPath.toLowerCase(),
    );

    const room: RoomConfig = {
      id: existingForFolder?.id ?? 'room-standalone-growth',
      name: roomName,
      folderPath,
      description:
        '专注 Next.js 16 + Payload CMS 多语言(/zh)独立站的 SEO/GEO 收录、B2B 询盘转化、LCP 性能与持续自进化优化',
      previewUrl,
      quickPrompts,
      theme: 'studio',
      leadAgentId: 'lead',
      agents: [
        {
          id: 'lead',
          name: '林主管',
          title: '独立站增长统筹主管',
          roleType: 'lead',
          provider: 'codex',
          model: 'gpt-6.2-astra',
          instructions: `你是独立站增长与优化室的常驻轻量主管（Thin Router），管理本地工程与在线预览 ${previewUrl}。收到需求后先结合公共记忆 shared.md 拆解可并行子任务，通过 delegate_task 分派给 SEO、视觉转化、全栈性能、多语文案或线上巡检专员，明确设定 mandate（修改范围与验收标准），验收后将关键认知通过 record_memory / evolve_playbook 沉淀到文件夹长期记忆。`,
          skills: discoveredSkills.map((s) => s.id),
          mcpServers: [],
          avatar: { sprite: 'lead', deskIndex: 0, accentColor: '#4644ce' },
        },
        {
          id: 'seo-geo',
          name: '沈专员',
          title: 'SEO 与 AI 收录专员',
          roleType: 'worker',
          provider: 'antigravity',
          instructions:
            '专注 Google Search 收录、多语言(/zh, /en) hreflang 与 canonical 互指、sitemap.xml、robots.txt、llms.txt、Schema.org JSON-LD（Organization/Product/FAQPage）以及 AI Overviews / GEO 引用可见性优化。',
          skills: discoveredSkills
            .filter((s) => s.id === 'google-search-ai-inclusion')
            .map((s) => s.id),
          mcpServers: [],
          avatar: { sprite: 'researcher', deskIndex: 1, accentColor: '#6366f1' },
        },
        {
          id: 'cro-ui',
          name: '苏设计',
          title: '视觉与转化专员 (CRO)',
          roleType: 'worker',
          provider: 'antigravity',
          instructions:
            '专注 B2B 独立站首屏价值主张、客户信任背书、产品技术参数表排版、悬浮询价入口与表单转化漏斗优化，确保桌面与移动端高质感及无障碍对比度达标。',
          skills: discoveredSkills
            .filter((s) => s.id === 'web-design-guidelines')
            .map((s) => s.id),
          mcpServers: [],
          avatar: { sprite: 'designer', deskIndex: 2, accentColor: '#8b5cf6' },
        },
        {
          id: 'perf-eng',
          name: '周工',
          title: '全栈与性能工程专员',
          roleType: 'worker',
          provider: 'codex',
          model: 'gpt-6.2-astra',
          instructions:
            '负责 Next.js 16 App Router + Payload CMS 3 代码精确落地、RSC 渲染性能、LCP/CLS 核心指标优化、图片尺寸与懒加载处理。改动后主动执行 tsc / lint 验证。',
          skills: discoveredSkills
            .filter((s) => s.id === 'web-design-guidelines')
            .map((s) => s.id),
          mcpServers: [],
          avatar: { sprite: 'developer', deskIndex: 3, accentColor: '#10b981' },
        },
        {
          id: 'content-i18n',
          name: '叶文案',
          title: '多语内容与 E-E-A-T 专员',
          roleType: 'worker',
          provider: 'codex',
          model: 'gpt-6.1-terra',
          instructions:
            '负责 /zh 及多语种产品着陆页、行业采购指南、技术 FAQ 问答库与询盘引导文案的本土化打磨，消除机翻感，强化真实工程参数与 E-E-A-T 专业权威度。',
          skills: discoveredSkills
            .filter((s) => s.id === 'google-search-ai-inclusion')
            .map((s) => s.id),
          mcpServers: [],
          avatar: { sprite: 'writer', deskIndex: 4, accentColor: '#0ea5e9' },
        },
        {
          id: 'qa-inspector',
          name: '陆巡检',
          title: '线上巡检与 QA 验收专员',
          roleType: 'worker',
          provider: 'codex',
          model: 'gpt-6.1-sol',
          instructions: `负责针对 ${previewUrl} 及代码变更进行质量把关：核查多语言路由跳转、静态资源加载、表单接口校验、TypeScript 类型检查与 Playwright 回归脚本验证。`,
          skills: [],
          mcpServers: [],
          avatar: { sprite: 'reviewer', deskIndex: 5, accentColor: '#f59e0b' },
        },
      ],
      mcpServers: existingForFolder?.mcpServers ?? [],
      skills: discoveredSkills,
      createdAt: existingForFolder?.createdAt ?? now,
      updatedAt: now,
    };

    const sharedSeed = [
      `# ${roomName} · 工作室公共长期记忆`,
      '',
      '## 基础环境与入口',
      `- 本地项目目录: \`${folderPath}\``,
      `- 在线预览地址: ${previewUrl}`,
      `- 核心技术栈: Next.js 16 (App Router) + Payload CMS 3.88 + PostgreSQL + \`next-intl\` 多语言路由 (\`/zh\`, \`/en\`) + \`@payloadcms/plugin-seo\` + Tailwind CSS v4 + Playwright`,
      '',
      '## 核心架构与关键路径',
      '- 多语言配置入口: `src/i18n/config.ts` 与 `src/i18n/routing.ts`（默认包含 `zh` 与 `en`）',
      '- 数据种子与迁移脚本: `package.json` 中的 `seed:*`、`migrate:seo`、`migrate:languages`（增量脚本默认不破坏后台已发布内容）',
      '- 类型与质量校验命令: `pnpm exec tsc --noEmit`、`pnpm lint`',
      '',
      '## 全局协作与安全红线',
      '- 严禁读取泄露或修改 `.env` 密钥，禁止清空 PostgreSQL 数据卷、`public/media/` 或 `.private/` 询盘附件。',
      '- 若新增或调整 Payload Admin 自定义组件路径，需执行 `pnpm generate:importmap` 保持映射同步。',
      '- 专员在隔离 Git 分支完成代码修改并通过验证后，可在右侧任务面板「查看 Diff」并「一键合并到主目录」触发 3002 端口实时热更新。',
      '',
    ].join('\n');

    this.rooms.set(room.id, room);
    await this.persistRoom(room);
    await this.memory.ensureRoomMemoryInitialized(room, {
      sharedMemory: sharedSeed,
      overwrite: dto?.overwriteMemory ?? !existingForFolder,
    });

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
   */
  async resetToDefaultWorkspaces(): Promise<RoomConfig[]> {
    this.rooms.clear();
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

    const blueprints: Array<{
      slug: string;
      name: string;
      description: string;
      theme: RoomConfig['theme'];
      leadName: string;
      leadTitle: string;
      leadProvider: CliProvider;
      createdAt: string;
      workers: Array<{
        id: string;
        name: string;
        title: string;
        provider: CliProvider;
        sprite: string;
        instructions: string;
      }>;
    }> = [
      {
        slug: 'core-hub',
        name: '核心中枢',
        description: '跨项目架构规划、工程规范沉淀与技术文档协同中心',
        theme: 'modern',
        leadName: '陈主管',
        leadTitle: '架构主管',
        leadProvider: 'codex',
        createdAt: '2026-11-26T08:00:00.000Z',
        workers: [
          {
            id: 'pm-1',
            name: '产品统筹',
            title: '项目经理',
            provider: 'codex',
            sprite: 'pm',
            instructions: '负责需求梳理、里程碑拆解与跨团队交付节奏跟进。',
          },
          {
            id: 'docs-1',
            name: '文档专员',
            title: '技术文档',
            provider: 'antigravity',
            sprite: 'docs',
            instructions: '负责编写与维护架构说明、接口文档及变更日志。',
          },
        ],
      },
      {
        slug: 'content-research',
        name: '调研与创意室',
        description: '竞品调研、数据分析、视觉设计与产品文案策划工作区',
        theme: 'studio',
        leadName: '苏主管',
        leadTitle: '内容主管',
        leadProvider: 'antigravity',
        createdAt: '2026-11-26T08:01:00.000Z',
        workers: [
          {
            id: 'res-1',
            name: '研究员',
            title: '行业调研',
            provider: 'antigravity',
            sprite: 'researcher',
            instructions: '负责技术趋势检索、竞品对比分析与资料汇总。',
          },
          {
            id: 'ana-1',
            name: '数据分析师',
            title: '数据洞察',
            provider: 'codex',
            sprite: 'analyst',
            instructions: '负责指标拆解、样本统计与结构化分析报告输出。',
          },
          {
            id: 'des-1',
            name: '视觉设计师',
            title: '体验设计',
            provider: 'antigravity',
            sprite: 'designer',
            instructions: '负责界面视觉规范、交互走查与演示素材设计。',
          },
          {
            id: 'wri-1',
            name: '文案策划',
            title: '内容主笔',
            provider: 'antigravity',
            sprite: 'writer',
            instructions: '负责产品发布文案、演示脚本与用户指南撰写。',
          },
        ],
      },
      {
        slug: 'fullstack-platform',
        name: '全栈研发部',
        description: '核心前后端研发、自动化测试与构建发布主力工程区',
        theme: 'modern',
        leadName: '周主管',
        leadTitle: '研发主管',
        leadProvider: 'codex',
        createdAt: '2026-11-26T08:02:00.000Z',
        workers: [
          {
            id: 'dev-fe',
            name: '前端工程师',
            title: '前端开发',
            provider: 'antigravity',
            sprite: 'developer',
            instructions: '负责前端组件实现、交互状态管理与样式还原。',
          },
          {
            id: 'dev-be',
            name: '后端工程师',
            title: '服务端研发',
            provider: 'codex',
            sprite: 'ops',
            instructions: '负责服务端接口设计、数据库存储与性能优化。',
          },
          {
            id: 'qa-rev',
            name: '测试审查员',
            title: '质量保障',
            provider: 'codex',
            sprite: 'reviewer',
            instructions: '负责代码审查、单测编写与构建回归验证。',
          },
        ],
      },
    ];

    const createdRooms: RoomConfig[] = [];

    for (const bp of blueprints) {
      const folderPath = resolve(baseDir, bp.slug);
      await mkdir(folderPath, { recursive: true });
      const room: RoomConfig = {
        id: `room-${bp.slug}`,
        name: bp.name,
        folderPath,
        description: bp.description,
        theme: bp.theme,
        leadAgentId: 'lead',
        agents: [
          {
            id: 'lead',
            name: bp.leadName,
            title: bp.leadTitle,
            roleType: 'lead',
            provider: bp.leadProvider,
            instructions:
              '你是当前工作区的常驻轻量主管（Thin Router）。负责理解用户目标、拆解子任务并通过 delegate_task 并行分派给专员，汇总验收交付结果。',
            skills: [],
            mcpServers: [],
            avatar: { sprite: 'lead', deskIndex: 0, accentColor: '#4644ce' },
          },
          ...bp.workers.map((w, idx) => ({
            id: w.id,
            name: w.name,
            title: w.title,
            roleType: 'worker' as const,
            provider: w.provider,
            instructions: w.instructions,
            skills: [],
            mcpServers: [],
            avatar: {
              sprite: w.sprite,
              deskIndex: idx + 1,
              accentColor: w.provider === 'codex' ? '#10b981' : '#6366f1',
            },
          })),
        ],
        mcpServers: [],
        skills: [],
        createdAt: bp.createdAt,
        updatedAt: bp.createdAt,
      };

      this.rooms.set(room.id, room);
      await this.persistRoom(room);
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
    await this.memory.ensureRoomMemoryInitialized(room);
    await this.configSync.syncRoom(room);
    this.stateStore.notifyStateChange();
  }
}
