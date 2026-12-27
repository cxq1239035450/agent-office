import {
  CLI_PROVIDERS,
  type CliProvider,
  type CliRuntimeAdapter,
  type ProviderAvailability,
} from '@agent-office/shared';
import { AntigravityAdapter } from './antigravity.adapter';
import { CodexAdapter } from './codex.adapter';
import { FactoryAdapter } from './factory.adapter';
import { ClaudeAdapter } from './claude.adapter';
import { safeProbe } from './provider-diagnostics';

/** Keep process factories on the server and share only capability metadata with the renderer. */
export function createAdapters(): Record<CliProvider, CliRuntimeAdapter> {
  return {
    codex: new CodexAdapter(),
    antigravity: new AntigravityAdapter(),
    factory: new FactoryAdapter(),
    claude: new ClaudeAdapter(),
  };
}

export async function probeAdapters(
  adapters: Record<CliProvider, CliRuntimeAdapter>,
) {
  const entries = await Promise.all(
    CLI_PROVIDERS.map(
      async (id) => [id, await safeProbe(adapters[id])] as const,
    ),
  );
  return Object.fromEntries<ProviderAvailability>(entries) as Record<
    CliProvider,
    ProviderAvailability
  >;
}
