import { BadRequestException } from '@nestjs/common';
import {
  CLI_EFFORTS,
  type CliProvider,
  type ProviderAvailability,
  type ReasoningEffort,
} from '@agent-office/shared';
import { sanitizeCliIdentifier } from './fs-safety';

/** Filter untrusted model metadata before exposing it or using it as a CLI argument. */
export function supportedEfforts(
  provider: CliProvider,
  values: unknown[],
): ReasoningEffort[] {
  return CLI_EFFORTS[provider].filter((level) => values.includes(level));
}

/** A blank selection removes the override. Never forward arbitrary room.json values to a CLI. */
export function cliEffort(
  provider: CliProvider,
  value: unknown,
): ReasoningEffort | undefined {
  if (value === undefined || value === '') return undefined;
  const level = CLI_EFFORTS[provider].find((item) => item === value);
  if (!level) throw new BadRequestException('所选引擎不支持该思考程度。');
  return level;
}

/** Validate against the last locally advertised choices without starting CLIs during a save. */
export function modelSettings(
  provider: CliProvider,
  rawModel: unknown,
  rawEffort: unknown,
  catalog?: ProviderAvailability,
) {
  if (rawModel !== undefined && typeof rawModel !== 'string')
    throw new BadRequestException('模型 ID 必须为字符串。');
  let model = sanitizeCliIdentifier(rawModel, 'model');
  const reasoningEffort = cliEffort(provider, rawEffort);
  const options = catalog?.models?.find(
    (item) => item.id === (model ?? catalog.defaultModel),
  )?.reasoningEfforts;
  if (reasoningEffort && options && !options.includes(reasoningEffort)) {
    throw new BadRequestException(
      '该模型不支持所选思考程度，请重新选择或跟随 CLI 默认。',
    );
  }
  // agy publishes effort-specific model IDs. Keep explicit overrides and the selected variant in sync.
  if (provider === 'antigravity' && model && reasoningEffort && options) {
    model = model.replace(
      /-(none|low|medium|high|xhigh|max)$/,
      '-' + reasoningEffort,
    );
  }
  return { model, reasoningEffort };
}
