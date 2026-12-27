import {
  CLI_ENGINES,
  CLI_PROVIDERS,
  type CliProvider,
} from '@agent-office/shared';

export const ENGINE_IDS = CLI_PROVIDERS;
export const ENGINE_LABELS = Object.fromEntries<string>(
  ENGINE_IDS.map((id) => [id, CLI_ENGINES[id].label]),
) as Record<CliProvider, string>;

export function engineTargetLabel(_provider: CliProvider) {
  return '模型';
}
