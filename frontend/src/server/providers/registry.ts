/**
 * Named provider registry with per-provider health, circuit breaker and backoff.
 *
 * Workbenches share Horizon, Stellar RPC, EVM RPC, DexScreener and GoPlus.
 * Each name has one process-wide circuit so an outage stops repeated slow
 * calls from every workbench, not only the caller that first observed it.
 */

import { ProviderCircuitRegistry, type CircuitState } from "./adapter";

export const REGISTERED_PROVIDER_IDS = [
  "horizon",
  "stellar_rpc",
  "evm_rpc",
  "dexscreener",
  "goplus",
] as const;

export type RegisteredProviderId = (typeof REGISTERED_PROVIDER_IDS)[number];

export type RegisteredProviderHealthStatus = "unknown" | "healthy" | "degraded" | "unavailable";

export type RegisteredProviderHealth = {
  id: RegisteredProviderId;
  label: string;
  status: RegisteredProviderHealthStatus;
  circuitState: CircuitState;
  consecutiveFailures: number;
  sampleCount: number;
  errorRate: number;
  averageLatencyMs: number;
  nextRetryAt: string | null;
  detail: string;
};

export type ProviderRegistryHealth = {
  checkedAt: string;
  overallStatus: RegisteredProviderHealthStatus;
  providers: RegisteredProviderHealth[];
};

export type ProviderRegistryConfig = {
  failureThreshold?: number;
  openMs?: number;
  maxRetries?: number;
  backoffMs?: number;
  maxRetryDelayMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
};

const PROVIDER_LABELS: Record<RegisteredProviderId, string> = {
  horizon: "Horizon",
  stellar_rpc: "Stellar RPC",
  evm_rpc: "EVM RPC",
  dexscreener: "DexScreener",
  goplus: "GoPlus",
};

export class ProviderUnavailableError extends Error {
  readonly code = "provider_unavailable" as const;
  readonly provider: RegisteredProviderId;
  readonly reason: "circuit_open";

  constructor(provider: RegisteredProviderId, message?: string) {
    super(message ?? `${PROVIDER_LABELS[provider]} is unavailable because its circuit is open.`);
    this.name = "ProviderUnavailableError";
    this.provider = provider;
    this.reason = "circuit_open";
  }
}

export function isProviderUnavailableError(error: unknown): error is ProviderUnavailableError {
  return (
    error instanceof ProviderUnavailableError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "ProviderUnavailableError" &&
      (error as { code?: unknown }).code === "provider_unavailable")
  );
}

function boundedEnvInteger(name: string, fallback: number, minimum: number, maximum: number) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= minimum && value <= maximum ? value : fallback;
}

function defaultSleep(milliseconds: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

export function backoffDelayMs(
  attempt: number,
  options: { backoffMs?: number; maxRetryDelayMs?: number; random?: () => number; retryAfterMs?: number } = {},
): number {
  if (options.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs) && options.retryAfterMs >= 0) {
    return Math.min(options.maxRetryDelayMs ?? 5_000, options.retryAfterMs);
  }
  const exponential = (options.backoffMs ?? 250) * 2 ** Math.max(0, attempt);
  const jitter = 0.5 + (options.random ?? Math.random)();
  return Math.min(options.maxRetryDelayMs ?? 5_000, Math.round(exponential * jitter));
}

function hostOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function urlOf(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === "object" && typeof (input as { url?: unknown }).url === "string") {
    return (input as { url: string }).url;
  }
  return undefined;
}

const suffix = (...suffixes: string[]) => (host: string) => suffixes.some((value) => host === value || host.endsWith(`.${value}`));

function configuredHost(envNames: string[]): Set<string> {
  const hosts = new Set<string>();
  for (const name of envNames) {
    const host = hostOf(process.env[name]);
    if (host) hosts.add(host);
  }
  return hosts;
}

/** Maps a fetch target onto a registered provider. Unknown hosts stay unguarded. */
export function resolveRegisteredProvider(input: unknown): RegisteredProviderId | undefined {
  const host = hostOf(urlOf(input));
  if (!host) return undefined;

  if (configuredHost(["HORIZON_URL", "STELLAR_HORIZON_URL"]).has(host) || host.startsWith("horizon") || host.includes(".horizon")) {
    return "horizon";
  }
  if (
    configuredHost(["STELLAR_RPC_URL", "SOROBAN_RPC_URL", "NEXT_PUBLIC_STELLAR_TESTNET_RPC_URL"]).has(host) ||
    host.includes("soroban") ||
    /^rpc[.-].*stellar\.org$/.test(host)
  ) {
    return "stellar_rpc";
  }
  if (suffix("dexscreener.com")(host)) return "dexscreener";
  if (suffix("gopluslabs.io")(host)) return "goplus";
  if (
    configuredHost(["EVM_RPC_URL", "GOAT_RPC_URL", "NEXT_PUBLIC_GOAT_RPC_URL"]).has(host) ||
    suffix("publicnode.com", "alchemy.com", "infura.io", "quiknode.pro", "ankr.com", "llamarpc.com")(host) ||
    /(?:^|[.-])rpc(?:[.-]|$)/.test(host)
  ) {
    return "evm_rpc";
  }
  return undefined;
}

function isRetryableStatus(status: number) {
  return status === 429 || status >= 500;
}

export class ProviderRegistry {
  readonly circuits: ProviderCircuitRegistry;
  private readonly config: Required<Pick<ProviderRegistryConfig, "openMs" | "maxRetries" | "backoffMs" | "maxRetryDelayMs">> &
    Pick<ProviderRegistryConfig, "now" | "sleep" | "random">;

  constructor(config: ProviderRegistryConfig = {}) {
    const openMs = config.openMs ?? boundedEnvInteger("PROVIDER_CIRCUIT_OPEN_MS", 30_000, 1_000, 300_000);
    this.circuits = new ProviderCircuitRegistry({
      failureThreshold: config.failureThreshold ?? boundedEnvInteger("PROVIDER_CIRCUIT_FAILURE_THRESHOLD", 3, 1, 10),
      openMs,
      now: config.now,
    });
    this.config = {
      openMs,
      maxRetries: config.maxRetries ?? boundedEnvInteger("PROVIDER_MAX_RETRIES", 2, 0, 3),
      backoffMs: config.backoffMs ?? 250,
      maxRetryDelayMs: config.maxRetryDelayMs ?? 5_000,
      now: config.now,
      sleep: config.sleep,
      random: config.random,
    };
  }

  now() {
    return (this.config.now ?? Date.now)();
  }

  state(id: RegisteredProviderId): CircuitState {
    return this.circuits.state(id);
  }

  acquire(id: RegisteredProviderId): CircuitState {
    return this.circuits.acquire(id);
  }

  success(id: RegisteredProviderId, latencyMs: number) {
    this.circuits.success(id, latencyMs);
  }

  failure(id: RegisteredProviderId, latencyMs: number) {
    this.circuits.failure(id, latencyMs, true);
  }

  reset() {
    this.circuits.reset();
  }

  retryAfterSeconds(id: RegisteredProviderId): number {
    const snapshot = this.circuits.snapshots().find((entry) => entry.key === id);
    if (!snapshot || snapshot.state !== "open" || snapshot.openedAt === undefined) return Math.ceil(this.config.openMs / 1000);
    const remaining = this.config.openMs - (this.now() - snapshot.openedAt);
    return Math.max(1, Math.ceil(remaining / 1000));
  }

  health(): ProviderRegistryHealth {
    const snapshots = new Map(this.circuits.snapshots().map((entry) => [entry.key, entry]));
    const providers = REGISTERED_PROVIDER_IDS.map((id) => {
      const snapshot = snapshots.get(id);
      const circuitState = snapshot?.state ?? "closed";
      const sampleCount = snapshot?.sampleCount ?? 0;
      const errorRate = snapshot?.errorRate ?? 0;
      const consecutiveFailures = snapshot?.consecutiveFailures ?? 0;
      const averageLatencyMs = snapshot?.averageLatencyMs ?? 0;
      let status: RegisteredProviderHealthStatus = "unknown";
      if (circuitState === "open") status = "unavailable";
      else if (circuitState === "half_open" || consecutiveFailures > 0) status = "degraded";
      else if (sampleCount > 0) status = "healthy";

      const nextRetryAt =
        circuitState === "open" && snapshot?.openedAt !== undefined
          ? new Date(snapshot.openedAt + this.config.openMs).toISOString()
          : null;

      const detail =
        status === "unknown"
          ? `${PROVIDER_LABELS[id]} has not been called yet.`
          : status === "unavailable"
            ? `${PROVIDER_LABELS[id]} circuit is open; calls fail immediately until the recovery probe.`
            : status === "degraded"
              ? `${PROVIDER_LABELS[id]} is degraded (${circuitState}, error rate ${errorRate.toFixed(2)}).`
              : `${PROVIDER_LABELS[id]} circuit is closed.`;

      return {
        id,
        label: PROVIDER_LABELS[id],
        status,
        circuitState,
        consecutiveFailures,
        sampleCount,
        errorRate: Number(errorRate.toFixed(3)),
        averageLatencyMs,
        nextRetryAt,
        detail,
      };
    });

    const overallStatus: RegisteredProviderHealthStatus = providers.some((provider) => provider.status === "unavailable")
      ? "unavailable"
      : providers.some((provider) => provider.status === "degraded")
        ? "degraded"
        : providers.some((provider) => provider.status === "healthy")
          ? "healthy"
          : "unknown";

    return { checkedAt: new Date(this.now()).toISOString(), overallStatus, providers };
  }

  /**
   * Runs `operation` behind the provider circuit. An open breaker throws
   * immediately. Retryable failures wait with exponential backoff.
   */
  async call<T>(id: RegisteredProviderId, operation: () => Promise<T>, options: { retries?: number } = {}): Promise<T> {
    const retries = Math.min(3, Math.max(0, options.retries ?? this.config.maxRetries));
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const startedAt = this.now();
      try {
        this.acquire(id);
      } catch {
        throw new ProviderUnavailableError(id);
      }
      try {
        const value = await operation();
        this.success(id, this.now() - startedAt);
        return value;
      } catch (error) {
        lastError = error;
        this.failure(id, this.now() - startedAt);
        if (this.state(id) === "open" || attempt === retries) break;
        const delay = backoffDelayMs(attempt, {
          backoffMs: this.config.backoffMs,
          maxRetryDelayMs: this.config.maxRetryDelayMs,
          random: this.config.random,
        });
        await (this.config.sleep ?? defaultSleep)(delay);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** Records the outcome of one HTTP provider response without consuming the body. */
  observeHttpResult(id: RegisteredProviderId, status: number, latencyMs: number) {
    if (isRetryableStatus(status)) this.failure(id, latencyMs);
    else this.success(id, latencyMs);
  }
}

const registryHolder = globalThis as typeof globalThis & {
  __goldenRaccoonProviderRegistry?: ProviderRegistry;
};

export function getProviderRegistry(): ProviderRegistry {
  registryHolder.__goldenRaccoonProviderRegistry ??= new ProviderRegistry();
  return registryHolder.__goldenRaccoonProviderRegistry;
}

export function resetProviderRegistryForTests(config?: ProviderRegistryConfig) {
  registryHolder.__goldenRaccoonProviderRegistry = new ProviderRegistry(config);
  return registryHolder.__goldenRaccoonProviderRegistry;
}

export function getProviderRegistryHealth(): ProviderRegistryHealth {
  return getProviderRegistry().health();
}
