import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { CLI_PROVIDERS, type RoomConfig } from '@agent-office/shared';

/** Keep path keys stable across restarts, including the grants scoped to each folder. */
export function folderKey(folder: string): string {
  const path = resolve(folder);
  return createHash('sha256')
    .update(process.platform === 'win32' ? path.toLowerCase() : path)
    .digest('hex');
}

/** Validate the fields used by the workspace, memory and provider synchronizers. */
export function parseRoom(raw: string, folderPath: string): RoomConfig {
  let room: RoomConfig;
  try {
    room = JSON.parse(raw) as RoomConfig;
  } catch {
    throw new BadRequestException(
      'room.json 不是有效的 JSON，请修正格式后重新打开工作区。',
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
        [...CLI_PROVIDERS, 'mastra'].includes(agent.provider) &&
        Array.isArray(agent.skills) &&
        Array.isArray(agent.mcpServers) &&
        agent.avatar,
    ) ||
    new Set(room.agents.map((agent) => agent.id)).size !== room.agents.length
  ) {
    throw new BadRequestException(
      'room.json 的工作区或成员配置不完整，请补全后重新打开工作区。',
    );
  }
  // Never let a copied configuration redirect writes to the old project.
  room.folderPath = folderPath;
  return room;
}
