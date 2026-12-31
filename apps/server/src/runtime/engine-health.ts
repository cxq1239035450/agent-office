import {
  CLI_PROVIDERS,
  type CliProvider,
  type EngineFailureKind,
  type EngineStates,
  type ProviderAvailability,
  type TaskRecord,
} from '@agent-office/shared';

/** Default number of specialist runs one engine executes at once, across all rooms. */
export const DEFAULT_ENGINE_LIMIT = 3;
const DEFAULT_COOLDOWN_MS = 60_000;
/** A failure that needs the user stops steering work away once it is this old. */
const FAILURE_MEMORY_MS = 10 * 60_000;

/** Reads `AGENT_OFFICE_MAX_PARALLEL_PER_ENGINE` (1-32), falling back to the default. */
export function engineLimit(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.AGENT_OFFICE_MAX_PARALLEL_PER_ENGINE);
  return Number.isInteger(value) && value >= 1
    ? Math.min(32, value)
    : DEFAULT_ENGINE_LIMIT;
}

/** Reads `AGENT_OFFICE_ENGINE_COOLDOWN_SECONDS` (0-600, 0 turns the rest off). */
export function engineCooldownMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AGENT_OFFICE_ENGINE_COOLDOWN_SECONDS;
  const value = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(value) && value >= 0
    ? Math.min(600, value) * 1000
    : DEFAULT_COOLDOWN_MS;
}

/**
 * What recent runs say about each engine. A rate limit rests the engine for a short while so
 * queued work does not run straight into the same limit; other engine failures are remembered
 * until a run succeeds. Kept in memory: a restart starts with a clean slate.
 */
export class EngineHealth {
  private readonly cooling = new Map<CliProvider, number>();
  private readonly failures = new Map<
    CliProvider,
    { kind: EngineFailureKind; at: number }
  >();
  private readonly sleepers = new Set<() => void>();
  private closed = false;

  constructor(
    private readonly cooldownMs: () => number = engineCooldownMs,
    private readonly clock: () => number = Date.now,
  ) {}

  failed(provider: CliProvider, kind: EngineFailureKind): void {
    const now = this.clock();
    this.failures.set(provider, { kind, at: now });
    const rest = this.cooldownMs();
    if (kind === 'rate_limit' && rest > 0)
      this.cooling.set(provider, now + rest);
  }

  succeeded(provider: CliProvider): void {
    this.failures.delete(provider);
    this.cooling.delete(provider);
  }

  /** Milliseconds the engine still rests, or 0. */
  coolingFor(provider: CliProvider): number {
    const until = this.cooling.get(provider);
    if (!until) return 0;
    const left = until - this.clock();
    if (left <= 0) this.cooling.delete(provider);
    return Math.max(0, left);
  }

  /** Resolves when the engine's rest is over, or at once on shutdown. */
  async rested(provider: CliProvider): Promise<void> {
    for (;;) {
      const left = this.coolingFor(provider);
      if (left <= 0 || this.closed) return;
      await new Promise<void>((wake) => {
        const done = () => {
          clearTimeout(timer);
          this.sleepers.delete(done);
          wake();
        };
        const timer = setTimeout(done, left);
        timer.unref?.();
        this.sleepers.add(done);
      });
    }
  }

  close(): void {
    this.closed = true;
    for (const wake of Array.from(this.sleepers)) wake();
  }

  /** Probe results, load from the task table and recent failures in one view per engine. */
  states(
    probes: Partial<Record<CliProvider, ProviderAvailability>> | null,
    active: ReadonlyArray<Pick<TaskRecord, 'provider' | 'status'>>,
    limit = engineLimit(),
  ): EngineStates {
    const now = this.clock();
    const states: EngineStates = {};
    for (const provider of CLI_PROVIDERS) {
      const probe = probes?.[provider];
      const mine = active.filter((t) => t.provider === provider);
      const left = this.coolingFor(provider);
      const failure = this.failures.get(provider);
      if (failure && now - failure.at > FAILURE_MEMORY_MS)
        this.failures.delete(provider);
      const lastFailure = this.failures.get(provider);
      states[provider] = {
        ...(probe ? { available: probe.available } : {}),
        ...(probe?.reason && !probe.available ? { reason: probe.reason } : {}),
        running: mine.filter(
          (t) => t.status === 'running' || t.status === 'waiting_approval',
        ).length,
        queued: mine.filter((t) => t.status === 'queued').length,
        limit,
        ...(left > 0
          ? { coolingUntil: new Date(now + left).toISOString() }
          : {}),
        ...(lastFailure
          ? {
              lastFailure: {
                kind: lastFailure.kind,
                at: new Date(lastFailure.at).toISOString(),
              },
            }
          : {}),
      };
    }
    return states;
  }
}
