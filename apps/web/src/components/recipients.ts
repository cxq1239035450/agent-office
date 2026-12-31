import { collaborationWorkers, type RoomConfig } from '@agent-office/shared';
import { EVERYONE } from '../hooks/useDispatchRuns';

const EVERYONE_NAMES = new Set(['全员', '所有人', '全体', 'all', 'everyone']);
const LEAD_NAMES = new Set(['主管', 'lead']);

/**
 * `@name rest` at the start of a message addresses one member, `@全员` every specialist and
 * `@主管` the lead. Returns undefined when the prefix names nobody in this workspace, so an
 * ordinary message that happens to start with `@` is sent unchanged.
 */
export function parseMention(
  room: RoomConfig,
  text: string,
): { to: string; text: string } | undefined {
  const match = /^[@＠](\S+)\s+([\s\S]+)$/.exec(text.trim());
  if (!match) return undefined;
  const name = match[1].toLocaleLowerCase();
  const rest = match[2].trim();
  if (!rest) return undefined;
  if (EVERYONE_NAMES.has(name))
    return collaborationWorkers(room).length >= 2
      ? { to: EVERYONE, text: rest }
      : undefined;
  if (LEAD_NAMES.has(name)) return { to: room.leadAgentId, text: rest };
  const agent = room.agents.find(
    (a) => a.name.toLocaleLowerCase() === name || a.id.toLowerCase() === name,
  );
  return agent ? { to: agent.id, text: rest } : undefined;
}
