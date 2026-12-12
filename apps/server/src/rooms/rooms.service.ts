import {
  BadRequestException,
  ConflictException,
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
import { LEAD_REVIEW_PROTOCOL } from '../common/orchestrator-tools';
import { folderKey, parseRoom, RoomHistory, type RoomBackup } from './room-history';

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
  private readonly history: RoomHistory;
  private readonly folders = new Map<string, string>();
  private readonly removed = new Set<string>();
  private readonly issues = new Map<string, string>();
  private readonly diskVersions = new Map<string, string>();
  private damagedRegistry = false;

  constructor(
    private readonly configSync: ConfigSyncService,
    private readonly stateStore: StateStoreService,
    @Optional() memoryService?: MemoryService,
  ) {
    this.memory = memoryService ?? new MemoryService();
    this.history = new RoomHistory(this.stateStore.dataDir);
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
    const key = folderKey(absPath);
    const path = await this.roomPath(absPath);
    // Only ENOENT on a previously unknown folder means a new workspace.
    if (this.folders.has(key) || await readOptional(path) !== undefined) {
      return this.reopen(absPath);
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

  async updateRoom(roomId: string, dto: UpdateRoomDto): Promise<RoomConfig> {
    return this.editRoom(roomId, room => {
      if (dto.name !== undefined) room.name = dto.name.trim() || room.name;
      if (dto.description !== undefined) room.description = dto.description;
      if (dto.previewUrl !== undefined) {
        room.previewUrl = dto.previewUrl.trim() || undefined;
      }
      if (dto.quickPrompts !== undefined) {
        room.quickPrompts = dto.quickPrompts;
      }
      if (dto.theme !== undefined) room.theme = dto.theme;
      return room;
    });
  }

  async removeRoom(roomId: string): Promise<{ removed: boolean }> {
    const { folderPath } = this.getRoom(roomId);
    return withFileLock(await this.roomPath(folderPath), async () => {
      const room = this.getRoom(roomId);
      this.assertIdle(roomId);
      const key = folderKey(folderPath);
      await this.history.remember(room);
      this.stateStore.removeRegisteredRoom(roomId);
      this.removed.add(key);
      this.rooms.delete(roomId);
      this.diskVersions.delete(key);
      this.issues.delete(key);
      await this.saveLegacyMirror();
      this.stateStore.notifyStateChange();
      return { removed: true };
    });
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
    return this.editRoom(roomId, room => {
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
      return agent;
    });
  }

  async updateAgent(
    roomId: string,
    agentId: string,
    dto: UpdateAgentDto,
  ): Promise<AgentProfile> {
    if (dto.provider !== undefined) assertProvider(dto.provider);
    return this.editRoom(roomId, room => {
      const agent = room.agents.find((a) => a.id === agentId);
      if (!agent) {
        throw new NotFoundException(`Agent ${agentId} not found`);
      }
      if (dto.name !== undefined) agent.name = dto.name.trim() || agent.name;
      if (dto.title !== undefined) agent.title = dto.title.trim() || agent.title;
      if (dto.provider !== undefined) {
        if (dto.provider !== agent.provider && dto.model === undefined) agent.model = undefined;
        agent.provider = dto.provider;
      }
      if (dto.model !== undefined) {
        agent.model = dto.model.trim() || undefined;
      }
      if (dto.instructions !== undefined) agent.instructions = dto.instructions;
      if (dto.sprite !== undefined) agent.avatar.sprite = dto.sprite;
      if (dto.skills !== undefined) agent.skills = dto.skills;
      if (dto.mcpServers !== undefined) agent.mcpServers = dto.mcpServers;

      return agent;
    });
  }

  async removeAgent(
    roomId: string,
    agentId: string,
  ): Promise<{ removed: boolean }> {
    return this.editRoom(roomId, room => {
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
    return this.editRoom(roomId, async room => {
      const safeId = dto.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
      if (!safeId) {
        throw new BadRequestException('Valid skill id is required');
      }

      const skillDir = await assertPathInsideRoot(room.folderPath, join('.agents', 'skills', safeId));
      await mkdir(skillDir, { recursive: true });
      const skillFile = await assertPathInsideRoot(skillDir, 'SKILL.md');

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

      await atomicWriteFile(skillFile, markdown);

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

      return room.skills.find((s) => s.id === safeId)!;
    });
  }

  async toggleSkill(
    roomId: string,
    skillId: string,
    enabled: boolean,
  ): Promise<SkillAssignment> {
    return this.editRoom(roomId, room => {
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
    return this.editRoom(roomId, async room => {
      const idx = room.skills.findIndex((s) => s.id === skillId);
      if (idx === -1) {
        throw new NotFoundException(`Skill ${skillId} not found`);
      }
      room.skills.splice(idx, 1);
      for (const agent of room.agents) {
        agent.skills = agent.skills.filter((s) => s !== skillId);
      }
      if (!/^[a-zA-Z0-9_-]+$/.test(skillId)) throw new BadRequestException('Invalid skill id');
      const skillDir = join(room.folderPath, '.agents', 'skills', skillId);
      // Validate the real path but unlink the skill itself, never the target of a symlink.
      await assertPathInsideRoot(room.folderPath, skillDir);
      await rm(skillDir, { recursive: true, force: true });
      return { removed: true };
    });
  }

  async upsertMcpServer(
    roomId: string,
    config: McpServerConfig,
  ): Promise<McpServerConfig> {
    return this.editRoom(roomId, room => {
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

      return normalized;
    });
  }

  async toggleMcpServer(
    roomId: string,
    serverName: string,
    enabled: boolean,
  ): Promise<McpServerConfig> {
    return this.editRoom(roomId, room => {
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
    return this.editRoom(roomId, room => {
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
  async loadRoomFromDisk(folderPath: string, sync = false): Promise<RoomConfig> {
    const folder = resolve(folderPath);
    const key = folderKey(folder);
    this.folders.set(key, folder);
    try {
      const path = await this.roomPath(folder);
      return await withFileLock(path, async () => {
        let raw = await readOptional(path);
        if (raw === undefined) throw new BadRequestException('未找到 room.json，请检查目录是否可访问，或选择备份恢复。');
        const room = parseRoom(raw, folder);
        this.assertIdentity(room);
        if (sync) this.assertIdle(room.id);
        this.issues.delete(key);
        const migrated = room.agents.filter(agent => String(agent.provider) === 'mastra');
        if (migrated.length) {
          for (const agent of migrated) {
            agent.provider = 'factory';
            delete agent.model;
            this.stateStore.clearAgentSession(room.id, agent.id);
          }
          room.updatedAt = new Date().toISOString();
          try {
            const backup = await assertPathInsideRoot(folder, path + '.before-factory.json');
            await writeFile(backup, raw, { encoding: 'utf-8', flag: 'wx' }).catch(error => {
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

  /** A preset may only initialize a new folder, never replace its existing team. */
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

    const room: RoomConfig = {
      id: randomUUID(),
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
          instructions:
            `你是独立站增长与优化室的常驻轻量主管（Thin Router），管理本地工程与在线预览 ${previewUrl}。` +
            '先结合公共记忆 shared.md 拆解任务，为 SEO、视觉转化、全栈性能、多语文案或线上巡检专员明确 mandate。' +
            LEAD_REVIEW_PROTOCOL +
            '翻译任务需核查语义、术语、链接和占位符。验收后通过 record_memory / evolve_playbook 将结论存入长期记忆。',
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
      mcpServers: [],
      skills: discoveredSkills,
      createdAt: now,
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

    return this.createConfig(room, sharedSeed);
  }

  private async loadRegistry(): Promise<void> {
    const registered = this.stateStore.listRegisteredFolders();
    let validMirror = true;
    try {
      const raw = await readOptional(this.legacyRegistryPath);
      if (raw !== undefined) {
        const data = JSON.parse(raw) as RegistryFile;
        if (!Array.isArray(data.roomFolders) || !Array.isArray(data.removedFolders ?? [])) {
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
    for (const room of this.rooms.values()) {
      this.assertIdle(room.id);
      await this.history.remember(room);
    }
    for (const key of this.folders.keys()) this.removed.add(key);
    this.rooms.clear();
    this.diskVersions.clear();
    this.issues.clear();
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
              '你是当前工作区的常驻轻量主管（Thin Router）。负责理解用户目标、拆解并行子任务并汇总交付结果。' +
              LEAD_REVIEW_PROTOCOL,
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

      if (!reset && await readOptional(await this.roomPath(folderPath)) !== undefined) {
        // A lost registry does not mean a default project is empty.
        const loaded = await this.loadRoomFromDisk(folderPath, true).catch(() => undefined);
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
      const payload = { roomFolders: [] as string[], removedFolders: [] as string[] };
      for (const [key, folder] of this.folders) {
        (this.removed.has(key) ? payload.removedFolders : payload.roomFolders).push(folder);
      }
      if (this.damagedRegistry) {
        const raw = await readOptional(this.legacyRegistryPath);
        if (raw !== undefined) {
          const backup = await assertPathInsideRoot(this.stateStore.dataDir, 'rooms-registry-' + randomUUID() + '.damaged');
          await atomicWriteFile(backup, raw);
        }
        this.damagedRegistry = false;
      }
      await atomicWriteFile(this.legacyRegistryPath, JSON.stringify(payload, null, 2));
    });
  }

  private roomPath(folder: string) {
    return assertPathInsideRoot(folder, join('.agent-office', 'room.json'));
  }

  private assertIdle(roomId: string): void {
    if (this.stateStore.snapshotTasks().some(task =>
      task.roomId === roomId && (['queued', 'running', 'waiting_approval'].includes(task.status) ||
        ['pending', 'reviewing', 'reworking'].includes(task.review?.status ?? '')))) {
      throw new ConflictException('工作室还有进行中的任务，请等待任务结束后再操作。');
    }
  }

  private assertIdentity(room: RoomConfig): void {
    const key = folderKey(room.folderPath);
    const previous = this.rooms.get(room.id);
    if (previous && folderKey(previous.folderPath) !== key) {
      throw new ConflictException('工作室 ID 与其他目录冲突，已保留原工作室。');
    }
    if (this.listRooms().some(other => folderKey(other.folderPath) === key && other.id !== room.id)) {
      throw new ConflictException('此目录的工作室 ID 已变化，无法覆盖已有工作室。');
    }
  }

  private report(folder: string, message: string, error: unknown): void {
    const key = folderKey(folder);
    const detail = error instanceof Error ? error.message : String(error);
    const issue = message + '：' + detail;
    this.logger.warn(folder + ' ' + issue);
    this.issues.set(key, issue);
  }

  private async sync(room: RoomConfig): Promise<void> {
    try {
      await this.configSync.syncRoom(room);
    } catch (error) {
      this.report(room.folderPath, '工作室已保留，CLI 配置同步失败', error);
    }
  }

  /** Refresh after the server port is known. One invalid provider file must not abort startup. */
  async refreshConfigSync(): Promise<void> {
    for (const room of this.listRooms()) await this.sync(room);
  }

  /** Commit only after reading or writing a valid file. Secondary failures stay recoverable. */
  private async activate(room: RoomConfig, raw: string, sync: boolean, sharedMemory?: string): Promise<void> {
    const key = folderKey(room.folderPath);
    this.assertIdentity(room);
    const previous = this.rooms.get(room.id);
    if (!previous) this.stateStore.upsertRegisteredRoom(room.id, room.folderPath);
    for (const agent of previous?.agents ?? []) {
      if (room.agents.find(next => next.id === agent.id)?.provider !== agent.provider) {
        this.stateStore.clearAgentSession(room.id, agent.id);
      }
    }
    this.folders.set(key, room.folderPath);
    this.removed.delete(key);
    this.diskVersions.set(key, raw);
    if (previous) {
      // Preserve references held by callers, but also remove settings absent in an older version.
      for (const field of Object.keys(previous)) {
        if (!Object.hasOwn(room, field)) Reflect.deleteProperty(previous, field);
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

  private async writeConfig(room: RoomConfig, path: string, sharedMemory?: string): Promise<void> {
    const raw = JSON.stringify(room, null, 2);
    parseRoom(raw, room.folderPath);
    await atomicWriteFile(path, raw);
    this.issues.delete(folderKey(room.folderPath));
    await this.activate(room, raw, true, sharedMemory);
  }

  private async createConfig(room: RoomConfig, sharedMemory?: string, reset = false): Promise<RoomConfig> {
    const folder = room.folderPath;
    const path = await this.roomPath(folder);
    await withFileLock(path, async () => {
      const existing = await readOptional(path);
      if (!reset && (this.folders.has(folderKey(folder)) || existing !== undefined)) {
        throw new ConflictException('目录已有工作室，请使用“新建工作区”打开原配置，或从“工作室恢复”找回。');
      }
      if (existing !== undefined) await this.backupSource(folder, existing, room.id);
      const ignore = await assertPathInsideRoot(folder, join('.agent-office', '.gitignore'));
      if (await readOptional(ignore) === undefined) {
        await atomicWriteFile(ignore, '# Ephemeral Super-Agent runtime artifacts\nruns/\nworktrees/\nbackups/\n');
      }
      await this.writeConfig(room, path, sharedMemory);
    });
    await this.saveLegacyMirror();
    return room;
  }

  /** Serialize read, draft mutation, backup and atomic replacement as one folder operation. */
  private async editRoom<T>(id: string, change: (draft: RoomConfig) => T | Promise<T>): Promise<T> {
    const folder = this.getRoom(id).folderPath;
    const path = await this.roomPath(folder);
    const key = folderKey(folder);
    return withFileLock(path, async () => {
      const current = this.getRoom(id);
      const raw = await readOptional(path);
      if (raw === undefined || raw !== this.diskVersions.get(key)) {
        const error = new ConflictException('磁盘上的配置已更改或丢失，请在“工作室恢复”中重新加载或恢复备份。');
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
    const rooms = new Map(this.listRooms().map(room => [folderKey(room.folderPath), room]));
    const entries: RoomRecoveryEntry[] = [];
    for (const [key, folderPath] of this.folders) {
      const room = rooms.get(key);
      const backups = await this.history.list(folderPath).catch(error => {
        this.report(folderPath, '无法读取备份列表', error);
        return [];
      });
      entries.push({
        key, folderPath, roomId: room?.id, name: room?.name ?? backups[0]?.name,
        issue: this.issues.get(key), removed: this.removed.has(key), backups,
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
    try {
      return await this.loadRoomFromDisk(folder, true);
    } finally {
      await this.saveLegacyMirror();
    }
  }

  retryRoom(key: string): Promise<RoomConfig> {
    return this.reopen(this.knownFolder(key));
  }

  private async backupSource(folder: string, raw: string, expectedId: string): Promise<void> {
    let source: RoomConfig;
    try {
      source = parseRoom(raw, folder);
    } catch {
      return this.history.keepDamaged(folder, raw);
    }
    if (source.id !== expectedId) throw new ConflictException('当前目录已有其他工作室，不能覆盖。');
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
}
