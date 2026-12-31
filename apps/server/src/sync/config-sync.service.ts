import { Injectable } from '@nestjs/common';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { McpServerConfig, RoomConfig } from '@agent-office/shared';
import {
  atomicWriteFile,
  backupOriginalFileOnce,
  mergeManagedMcpConfigJson,
  upsertManagedMarkdownBlock,
  upsertManagedTomlBlock,
  withFileLock,
} from '../common/fs-safety';
import { getServerSessionToken } from '../common/local-auth';
import {
  ORCHESTRATOR_SERVER_NAME,
  resolveOrchestratorEntryScript,
  resolveOrchestratorServerUrl,
} from '../common/orchestrator-constants';
import {
  LEAD_REVIEW_PROTOCOL,
  ORCHESTRATOR_AUTO_APPROVED_TOOLS,
} from '../common/orchestrator-tools';

/**
 * Non-destructively syncs `.agent-office/room.json` into provider-specific
 * managed sections inside `.agents/mcp_config.json`, `.factory/mcp.json`,
 * `.agent-office/AGENTS.md`, and `.codex/config.toml`,
 * preserving pre-existing project rules and user configurations (with first-touch backup).
 */
@Injectable()
export class ConfigSyncService {
  private readonly orchestratorEntryScript = resolveOrchestratorEntryScript();

  async syncRoom(room: RoomConfig): Promise<void> {
    await this.syncRoomToDir(room, room.folderPath, false, room.leadAgentId);
  }

  async syncRoomToDir(
    room: RoomConfig,
    targetDir: string,
    isWorkerWorktree = targetDir !== room.folderPath,
    agentId?: string,
  ): Promise<void> {
    const results = await Promise.allSettled([
      this.syncAntigravityConfig(room, targetDir, isWorkerWorktree, agentId),
      this.syncCodexConfig(room, targetDir, isWorkerWorktree, agentId),
      ...(room.agents.some((agent) => agent.provider === 'factory')
        ? [this.syncFactoryConfig(room, targetDir, isWorkerWorktree, agentId)]
        : []),
    ]);
    // Finish every write before returning an error, so callers can roll back or
    // remove a failed workspace without racing the other provider synchronizers.
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failed) throw failed.reason;
  }

  private buildEffectiveMcpServers(
    room: RoomConfig,
    isWorkerWorktree: boolean,
    agentId: string | undefined,
    provider: 'codex' | 'antigravity' | 'factory',
  ): McpServerConfig[] {
    const serverUrl = resolveOrchestratorServerUrl();

    const builtInOrchestrator: McpServerConfig = {
      name: ORCHESTRATOR_SERVER_NAME,
      transport: 'stdio',
      command: process.execPath,
      args: [this.orchestratorEntryScript],
      env: {
        AGENT_OFFICE_SERVER_URL: serverUrl,
        AGENT_OFFICE_SESSION_TOKEN: getServerSessionToken(),
        AGENT_OFFICE_ROOM_ID: room.id,
        // A shared CLI workspace can run the lead and several workers concurrently.
        // Their launcher supplies the real identity. Unidentified sessions get worker tools.
        ...(provider !== 'codex'
          ? {
              AGENT_OFFICE_CONFIG_ROLE: 'worker',
              AGENT_OFFICE_CONFIG_AGENT_ID: agentId ?? room.leadAgentId,
            }
          : {
              AGENT_OFFICE_ROLE: isWorkerWorktree ? 'worker' : 'lead',
              AGENT_OFFICE_AGENT_ID: agentId ?? room.leadAgentId,
            }),
        ...(process.versions.electron ||
        process.env.AGENT_OFFICE_ELECTRON_HOST === '1'
          ? { ELECTRON_RUN_AS_NODE: '1' }
          : {}),
      },
      enabled: true,
    };

    const userServers = room.mcpServers.filter(
      (s) => s.enabled && s.name !== ORCHESTRATOR_SERVER_NAME,
    );
    return [builtInOrchestrator, ...userServers];
  }

  private async syncAntigravityConfig(
    room: RoomConfig,
    targetDir: string,
    isWorkerWorktree: boolean,
    agentId?: string,
  ): Promise<void> {
    const agentsDir = join(targetDir, '.agents');
    const mcpFile = join(agentsDir, 'mcp_config.json');
    await mkdir(agentsDir, { recursive: true });

    const managedServers: Record<string, unknown> = {};
    for (const srv of this.buildEffectiveMcpServers(
      room,
      isWorkerWorktree,
      agentId,
      'antigravity',
    )) {
      managedServers[srv.name] =
        srv.transport === 'stdio'
          ? { command: srv.command, args: srv.args ?? [], env: srv.env ?? {} }
          : { url: srv.url };
    }

    await withFileLock(mcpFile, async () => {
      if (!isWorkerWorktree) {
        await backupOriginalFileOnce(
          room.folderPath,
          mcpFile,
          '_agentOfficeManaged',
        );
      }
      const existing = await readFile(mcpFile, 'utf-8').catch(() => '');
      const merged = mergeManagedMcpConfigJson(existing, managedServers);
      await atomicWriteFile(mcpFile, merged);
    });
  }

  private async syncFactoryConfig(
    room: RoomConfig,
    targetDir: string,
    isWorkerWorktree: boolean,
    agentId?: string,
  ): Promise<void> {
    const mcpFile = join(targetDir, '.factory', 'mcp.json');
    const managedServers: Record<string, unknown> = {};
    for (const srv of this.buildEffectiveMcpServers(
      room,
      isWorkerWorktree,
      agentId,
      'factory',
    )) {
      const env = { ...srv.env };
      if (srv.name === ORCHESTRATOR_SERVER_NAME) {
        // Factory expands env values at launch. Never persist the server token or
        // a seat's privileged identity in a config shared by concurrent members.
        for (const name of [
          'AGENT_OFFICE_SERVER_URL',
          'AGENT_OFFICE_SESSION_TOKEN',
          'AGENT_OFFICE_ROOM_ID',
          'AGENT_OFFICE_AGENT_ID',
          'AGENT_OFFICE_ROLE',
          'AGENT_OFFICE_TASK_ID',
        ])
          env[name] = '${' + name + '}';
      }
      managedServers[srv.name] =
        srv.transport === 'stdio'
          ? {
              type: 'stdio',
              command: srv.command,
              args: srv.args ?? [],
              env,
              disabled: false,
            }
          : { type: srv.transport, url: srv.url, disabled: false };
    }
    await withFileLock(mcpFile, async () => {
      const existing = await readFile(mcpFile, 'utf8').catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return '';
          throw error;
        },
      );
      // A malformed user config must stay recoverable instead of being reset.
      if (existing.trim()) {
        const parsed = JSON.parse(existing);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Factory MCP config must be a JSON object');
        }
      }
      if (!isWorkerWorktree) {
        await backupOriginalFileOnce(
          room.folderPath,
          mcpFile,
          '_agentOfficeManaged',
        );
      }
      await atomicWriteFile(
        mcpFile,
        mergeManagedMcpConfigJson(existing, managedServers),
      );
    });
  }

  private async syncCodexConfig(
    room: RoomConfig,
    targetDir: string,
    isWorkerWorktree: boolean,
    agentId?: string,
  ): Promise<void> {
    const lead = room.agents.find((a) => a.id === room.leadAgentId);
    const workers = room.agents.filter((a) => a.id !== room.leadAgentId);
    const enabledSkills = room.skills.filter((s) => s.enabled);

    const managedAgentsMdBody = [
      `## Agent Office Workspace: ${room.name}`,
      '',
      room.description || 'Managed by Agent Office (Super-Agent Architecture).',
      ...(room.previewUrl
        ? ['', `- **Live Preview URL**: ${room.previewUrl}`]
        : []),
      '',
      '### Super-Agent Collaboration & Self-Optimization Protocol',
      ...(!lead?.instructions?.includes(LEAD_REVIEW_PROTOCOL)
        ? [`- **主管派单与验收**: ${LEAD_REVIEW_PROTOCOL}`]
        : []),
      '- 涉及人工确认或需要跨重启追踪的子任务，优先用 start_workflow 指定专员和审批要求，将运行 ID 交给用户在“工作流”中跟进。等待批准期间不要重复派单。蜂巢模式使用 delegate_batch 并行拆单，单个任务使用 delegate_task，派单后用 wait_for_tasks 等待回执。',
      '- **任务回执**: 先核对 `wait_for_tasks` 返回的摘要、复查状态和证据；仅在需要排查细节时调用 `recall_task_log` 按行或关键词查阅日志。',
      '- **引擎调度**: `list_room_agents` 会返回每个引擎是否可用、在跑和排队的任务数、并发上限、是否在限流冷却。职责相当时优先选引擎可用且空闲的成员，并行任务尽量分散到不同引擎。回执带 `engineFailure`（未登录、限流、额度不足、网络、命令缺失）且没有文件改动时，把同一指令改派给其他引擎的成员，不要在同一引擎上重试；并在最终答复里告诉用户哪个引擎出了什么问题。',
      '- **Folder Long-Term Memory & Self-Optimization**: 工作室公共记忆存放在 `.agent-office/memory/shared.md`，每位员工的专属长期记忆与进化 SOP 存放在 `.agent-office/agents/<agentId>/{playbook.md,memory.md,lessons.jsonl}`。执行过程中探明新路径、踩坑结论或流程改进项时，调用 `record_memory` / `evolve_playbook` 持久化沉淀。',
      '- **Mandate & Human Approval**: 遇到高危变更或模糊决策，调用 `ask_user` 在办公区发起人工确认气泡。',
      '- **同事协同（专员）**: 需要同事掌握的信息时用 `ask_colleague` 提一个只读问题并当场等答复；不属于自己专长的独立工作用 `handoff_to_colleague` 交给同事，对方在自己的工作树完成并独立复查，你不用等待。每项任务最多 2 次、只限一层，结果统一由主管汇总给用户，并在交付报告里写明咨询或转交了什么。',
      '',
      '### Lead Agent (Router)',
      lead
        ? `- **${lead.name}** (\`${lead.id}\`, ${lead.provider}${lead.model ? `/${lead.model}` : ''}, ${lead.title}): ${lead.instructions}`
        : '- None',
      '',
      '### Worker Agents (Isolated Pool)',
      ...(workers.length > 0
        ? workers.map(
            (w) =>
              `- **${w.name}** (\`${w.id}\`, ${w.provider}${w.model ? `/${w.model}` : ''}): ${w.title} — ${w.instructions}` +
              (w.skills.length ? ` | Skills: ${w.skills.join(', ')}` : '') +
              (w.mcpServers.length ? ` | MCP: ${w.mcpServers.join(', ')}` : ''),
          )
        : ['- None']),
      '',
      '### Active Skills',
      ...(enabledSkills.length > 0
        ? enabledSkills.map((s) => `- \`${s.id}\`: ${s.path}`)
        : ['- None']),
    ].join('\n');

    // Write Agent Office's generated roster manifest inside `.agent-office/AGENTS.md`
    // so we NEVER modify or dirty a project's Git-tracked root `AGENTS.md`.
    const metaDir = join(targetDir, '.agent-office');
    await mkdir(metaDir, { recursive: true });
    const agentsMdPath = join(metaDir, 'AGENTS.md');
    await withFileLock(agentsMdPath, async () => {
      const existingMd = await readFile(agentsMdPath, 'utf-8').catch(() => '');
      const updatedMd = upsertManagedMarkdownBlock(
        existingMd,
        managedAgentsMdBody,
        'agent-office',
      );
      await atomicWriteFile(agentsMdPath, updatedMd);
    });

    const codexDir = join(targetDir, '.codex');
    const tomlPath = join(codexDir, 'config.toml');
    await mkdir(codexDir, { recursive: true });

    const tomlLines: string[] = [
      '# Managed by Agent Office ConfigSyncService (do not edit inside markers)',
    ];
    const usedSectionKeys = new Set<string>();
    for (const srv of this.buildEffectiveMcpServers(
      room,
      isWorkerWorktree,
      agentId,
      'codex',
    )) {
      const sectionKey = toMcpTomlSectionKey(srv.name);
      // A repeated TOML table makes Codex reject the whole config file, so a room.json edited
      // by hand with colliding names keeps only the first server instead of breaking every agent.
      if (usedSectionKeys.has(sectionKey)) {
        console.warn(
          `[config-sync] Skipping MCP server "${srv.name}": TOML section key "${sectionKey}" is already used in room ${room.id}`,
        );
        continue;
      }
      usedSectionKeys.add(sectionKey);
      tomlLines.push(`[mcp_servers.${sectionKey}]`);
      if (srv.name === ORCHESTRATOR_SERVER_NAME) {
        // wait_for_tasks supports a 30-minute wait plus response/transport grace.
        tomlLines.push('tool_timeout_sec = 1860');
      }
      if (srv.transport === 'stdio' && srv.command) {
        tomlLines.push(`command = ${tomlString(srv.command)}`);
        if (srv.args && srv.args.length > 0) {
          tomlLines.push(
            `args = [${srv.args.map((a) => tomlString(String(a))).join(',')}]`,
          );
        }
        if (srv.env && Object.keys(srv.env).length > 0) {
          tomlLines.push(`[mcp_servers.${sectionKey}.env]`);
          for (const [k, v] of Object.entries(srv.env)) {
            tomlLines.push(`${tomlKey(k)} = ${tomlString(String(v))}`);
          }
        }
        if (srv.name === ORCHESTRATOR_SERVER_NAME) {
          for (const toolName of ORCHESTRATOR_AUTO_APPROVED_TOOLS) {
            tomlLines.push(`[mcp_servers.${sectionKey}.tools.${toolName}]`);
            tomlLines.push(`approval_mode = "approve"`);
          }
        }
      } else if (srv.url) {
        tomlLines.push(`url = ${tomlString(srv.url)}`);
      }
      tomlLines.push('');
    }

    await withFileLock(tomlPath, async () => {
      if (!isWorkerWorktree) {
        await backupOriginalFileOnce(
          room.folderPath,
          tomlPath,
          '# BEGIN:agent-office-mcp',
        );
      }
      const existingToml = await readFile(tomlPath, 'utf-8').catch(() => '');
      const updatedToml = upsertManagedTomlBlock(
        existingToml,
        tomlLines.join('\n'),
        'agent-office-mcp',
      );
      await atomicWriteFile(tomlPath, updatedToml);
    });
  }
}

/** Environment variable names accepted for user MCP servers (POSIX portable names). */
export const MCP_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Codex `[mcp_servers.<key>]` table key for an MCP server name. Distinct names can collapse to the
 * same key (`a.b` and `a_b`), so callers accepting user input must reject such collisions.
 */
export function toMcpTomlSectionKey(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** True when a user server would overwrite the built-in orchestrator entry in either config file. */
export function isReservedMcpServerName(name: string): boolean {
  return (
    name === ORCHESTRATOR_SERVER_NAME ||
    toMcpTomlSectionKey(name) === toMcpTomlSectionKey(ORCHESTRATOR_SERVER_NAME)
  );
}

/**
 * Encodes a TOML basic string. `JSON.stringify` is not sufficient: it leaves U+007F unescaped and
 * emits lone-surrogate `\uD800` escapes, both of which TOML parsers reject.
 */
export function tomlString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (cp < 0x20 || cp === 0x7f)
      out += `\\u${cp.toString(16).toUpperCase().padStart(4, '0')}`;
    else if (cp >= 0xd800 && cp <= 0xdfff) out += '\\uFFFD';
    else out += ch;
  }
  return `${out}"`;
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}
