import type { CliProvider } from '@agent-office/shared';

export const ENGINE_LABELS = {
  codex: 'Codex CLI',
  antigravity: 'Antigravity CLI',
  factory: 'Factory CLI',
} satisfies Record<CliProvider, string>;

export const ENGINE_IDS = Object.keys(ENGINE_LABELS) as CliProvider[];

export function engineTargetLabel(_provider: CliProvider) {
  return '模型';
}
