import { CHARACTER_PRESETS } from '@agent-office/shared';

const ATLAS_SPRITE_IDS = new Set<string>(
  CHARACTER_PRESETS.map((preset) => preset.id),
);

export function resolveSpriteKey(
  spriteId?: string,
  roleType?: string,
  provider?: string,
): string {
  if (spriteId && ATLAS_SPRITE_IDS.has(spriteId)) return spriteId;
  if (roleType === 'lead') return 'lead';
  return provider === 'codex' ? 'developer' : 'researcher';
}
