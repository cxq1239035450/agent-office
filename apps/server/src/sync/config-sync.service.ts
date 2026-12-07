import { Injectable } from '@nestjs/common';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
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
import { ORCHESTRATOR_AUTO_APPROVED_TOOLS } from '../common/orchestrator-tools';

const ORCHESTRATOR_SERVER_NAME = 'agent-office-orchestrator';

/**
 * Non-destructively syncs `.agent-office/room.json` into provider-specific
 * managed sections inside `.agents/mcp_config.json`, `.factory/mcp.json`,
 * `.agent-office/AGENTS.md`, and `.codex/config.toml`,
 * preserving pre-existing project rules and user configurations (with first-touch backup).
 */
@Injectable()
export class ConfigSyncService {
  private readonly orchestratorEntryScript =
    process.env.AGENT_OFFICE_ORCHESTRATOR_SCRIPT ??
    resolve(
      __dirname,
      '..',
      '..',
      '..',
      '..',
      'packages',
      'orchestrator-mcp',
      'dist',
      'index.js',
    );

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
      ...(room.agents.some(agent => agent.provider === 'factory')
        ? [this.syncFactoryConfig(room, targetDir, isWorkerWorktree, agentId)] : []),
    ]);
    // Finish every write before returning an error, so callers can roll back or
    // remove a failed workspace without racing the other provider synchronizers.
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private buildEffectiveMcpServers(
    room: RoomConfig,
    isWorkerWorktree: boolean,
    agentId: string | undefined,
    provider: 'codex' | 'antigravity' | 'factory',
  ): McpServerConfig[] {
    const serverUrl =
      process.env.AGENT_OFFICE_SERVER_URL ??
      `http://127.0.0.1:${process.env.PORT ?? 3001}`;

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
          ? { AGENT_OFFICE_CONFIG_ROLE: 'worker', AGENT_OFFICE_CONFIG_AGENT_ID: agentId ?? room.leadAgentId }
          : { AGENT_OFFICE_ROLE: isWorkerWorktree ? 'worker' : 'lead', AGENT_OFFICE_AGENT_ID: agentId ?? room.leadAgentId }),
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
    for (const srv of this.buildEffectiveMcpServers(room, isWorkerWorktree, agentId, 'factory')) {
      const env = { ...srv.env };
      if (srv.name === ORCHESTRATOR_SERVER_NAME) {
        // Factory expands env values at launch. Never persist the server token or
        // a seat's privileged identity in a config shared by concurrent members.
        for (const name of [
          'AGENT_OFFICE_SERVER_URL', 'AGENT_OFFICE_SESSION_TOKEN', 'AGENT_OFFICE_ROOM_ID',
          'AGENT_OFFICE_AGENT_ID', 'AGENT_OFFICE_ROLE', 'AGENT_OFFICE_TASK_ID',
        ]) env[name] = '${' + name + '}';
      }
      managedServers[srv.name] = srv.transport === 'stdio'
        ? { type: 'stdio', command: srv.command, args: srv.args ?? [], env, disabled: false }
        : { type: srv.transport, url: srv.url, disabled: false };
    }
    await withFileLock(mcpFile, async () => {
      const existing = await readFile(mcpFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      // A malformed user config must stay recoverable instead of being reset.
      if (existing.trim()) {
        const parsed = JSON.parse(existing);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Factory MCP config must be a JSON object');
        }
      }
      if (!isWorkerWorktree) {
        await backupOriginalFileOnce(room.folderPath, mcpFile, '_agentOfficeManaged');
      }
      await atomicWriteFile(mcpFile, mergeManagedMcpConfigJson(existing, managedServers));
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
      '- **Thin Router & Fork-Join Barrier (Lead Agent)**: 负责全局意图拆解、权限边界（Mandate）设定与验收汇总；通过 `delegate_task(..., wait: false)` 并行派发多个子任务拿到 `taskIds` 后，立即调用 `wait_for_tasks(taskIds=[...])` 进入无轮询挂起等待状态，待收齐全部专员完成通知被唤醒后再统一汇总（禁止循环调用 `check_task_status` 轮询或提前结束）。',
      '- 涉及人工确认或需要跨重启追踪的子任务，优先用 start_workflow 指定专员和审批要求，将运行 ID 交给用户在“工作流”中跟进。等待批准期间不要重复派单。普通并行拆单继续使用 delegate_task 与 wait_for_tasks。',
      '- **Inline & Spill Context**: `wait_for_tasks` 唤醒后会一次性返回全部子任务的精简 Inline 摘要；仅在需要排查细节时调用 `recall_task_log` 按行或关键词召回 `.agent-office/runs/<taskId>.log`。',
      '- **Folder Long-Term Memory & Self-Optimization**: 工作室公共记忆存放在 `.agent-office/memory/shared.md`，每位员工的专属长期记忆与进化 SOP 存放在 `.agent-office/agents/<agentId>/{playbook.md,memory.md,lessons.jsonl}`。执行过程中探明新路径、踩坑结论或流程改进项时，调用 `record_memory` / `evolve_playbook` 持久化沉淀。',
      '- **Mandate & Human Approval**: 遇到高危变更或模糊决策，调用 `ask_user` 在办公区发起人工确认气泡。',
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
    for (const srv of this.buildEffectiveMcpServers(
      room,
      isWorkerWorktree,
      agentId,
      'codex',
    )) {
      const sectionKey = srv.name.replace(/[^a-zA-Z0-9_-]/g, '_');
      tomlLines.push(`[mcp_servers.${sectionKey}]`);
      if (srv.name === ORCHESTRATOR_SERVER_NAME) {
        // wait_for_tasks supports a 30-minute wait plus response/transport grace.
        tomlLines.push('tool_timeout_sec = 1860');
      }
      if (srv.transport === 'stdio' && srv.command) {
        tomlLines.push(`command = ${JSON.stringify(srv.command)}`);
        if (srv.args && srv.args.length > 0) {
          tomlLines.push(`args = ${JSON.stringify(srv.args)}`);
        }
        if (srv.env && Object.keys(srv.env).length > 0) {
          tomlLines.push(`[mcp_servers.${sectionKey}.env]`);
          for (const [k, v] of Object.entries(srv.env)) {
            tomlLines.push(`${k} = ${JSON.stringify(v)}`);
          }
        }
        if (srv.name === ORCHESTRATOR_SERVER_NAME) {
          for (const toolName of ORCHESTRATOR_AUTO_APPROVED_TOOLS) {
            tomlLines.push(`[mcp_servers.${sectionKey}.tools.${toolName}]`);
            tomlLines.push(`approval_mode = "approve"`);
          }
        }
      } else if (srv.url) {
        tomlLines.push(`url = ${JSON.stringify(srv.url)}`);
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
