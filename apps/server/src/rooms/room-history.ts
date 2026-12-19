import { BadRequestException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { RoomConfig } from '@agent-office/shared';
import { assertPathInsideRoot, atomicWriteFile } from '../common/fs-safety';

const VERSION_LIMIT = 20;
const VERSION_ID = /^\d{13}-[a-f0-9]{64}$/;
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');

/** A stable lookup key for a registered path, even when its drive is offline. */
export function folderKey(folder: string): string {
  const path = resolve(folder);
  return digest(process.platform === 'win32' ? path.toLowerCase() : path);
}

export interface RoomBackup {
  id: string;
  createdAt: string;
  name: string;
  agentCount: number;
}

/** Validate the fields used by the workspace, memory and provider synchronizers. */
export function parseRoom(raw: string, folderPath: string): RoomConfig {
  let room: RoomConfig;
  try {
    room = JSON.parse(raw) as RoomConfig;
  } catch {
    throw new BadRequestException(
      'room.json 不是有效的 JSON，请修复或选择备份恢复。',
    );
  }
  const validId = (id: string) =>
    typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id);
  if (
    !validId(room?.id) ||
    typeof room.name !== 'string' ||
    !room.name.trim() ||
    !validId(room.leadAgentId) ||
    !Array.isArray(room.agents) ||
    !room.agents.length ||
    !Array.isArray(room.skills) ||
    !Array.isArray(room.mcpServers) ||
    !room.agents.every(
      (agent) =>
        validId(agent?.id) &&
        typeof agent.name === 'string' &&
        ['codex', 'factory', 'antigravity', 'mastra'].includes(
          agent.provider,
        ) &&
        Array.isArray(agent.skills) &&
        Array.isArray(agent.mcpServers) &&
        agent.avatar,
    ) ||
    new Set(room.agents.map((agent) => agent.id)).size !== room.agents.length
  ) {
    throw new BadRequestException(
      'room.json 的工作室或成员配置不完整，请修复或选择备份恢复。',
    );
  }
  // Never let a copied configuration redirect writes to the old project.
  room.folderPath = folderPath;
  return room;
}

/**
 * Local, per-folder revisions outside managed repositories. Calls that create
 * history run under the same lock as the corresponding room.json mutation.
 */
export class RoomHistory {
  constructor(private readonly dataDir: string) {}

  private path(folder: string, file = '') {
    return assertPathInsideRoot(
      this.dataDir,
      join('room-history', folderKey(folder), file),
    );
  }

  private async versions(folder: string): Promise<string[]> {
    const dir = await this.path(folder);
    const files = await readdir(dir).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return files
      .filter(
        (name) => name.endsWith('.json') && VERSION_ID.test(name.slice(0, -5)),
      )
      .map((name) => name.slice(0, -5))
      .sort()
      .reverse();
  }

  async remember(room: RoomConfig): Promise<void> {
    const raw = JSON.stringify(room, null, 2);
    const versions = await this.versions(room.folderPath);
    const hash = digest(raw);
    if (versions[0]?.endsWith(hash)) {
      const latest = await this.path(room.folderPath, versions[0] + '.json');
      if ((await readFile(latest, 'utf8')) === raw) return;
    }
    const timestamp = Math.max(
      Date.now(),
      Number(versions[0]?.slice(0, 13) || 0) + 1,
    );
    await atomicWriteFile(
      await this.path(room.folderPath, timestamp + '-' + hash + '.json'),
      raw,
    );
    for (const id of versions.slice(VERSION_LIMIT - 1)) {
      await rm(await this.path(room.folderPath, id + '.json'), { force: true });
    }
  }

  /** Preserve unreadable source text before an explicitly requested repair. */
  async keepDamaged(folder: string, raw: string): Promise<void> {
    await atomicWriteFile(
      await this.path(folder, digest(raw) + '.damaged'),
      raw,
    );
  }

  async read(folder: string, id: string): Promise<RoomConfig> {
    if (typeof id !== 'string' || !VERSION_ID.test(id)) {
      throw new BadRequestException('请选择有效的工作室备份。');
    }
    const raw = await readFile(
      await this.path(folder, id + '.json'),
      'utf8',
    ).catch((error) => {
      if (error.code === 'ENOENT')
        throw new NotFoundException('备份已不存在，请刷新后重新选择。');
      throw error;
    });
    if (!id.endsWith(digest(raw)))
      throw new BadRequestException('备份校验失败，请选择其他版本。');
    return parseRoom(raw, folder);
  }

  async list(folder: string): Promise<RoomBackup[]> {
    const backups: RoomBackup[] = [];
    for (const id of await this.versions(folder)) {
      try {
        const room = await this.read(folder, id);
        backups.push({
          id,
          createdAt: new Date(Number(id.slice(0, 13))).toISOString(),
          name: room.name,
          agentCount: room.agents.length,
        });
      } catch (error) {
        // A single corrupt or concurrently expired version must not hide older backups.
        if (!(
          error instanceof BadRequestException ||
          error instanceof NotFoundException
        ))
          throw error;
      }
    }
    return backups;
  }
}
