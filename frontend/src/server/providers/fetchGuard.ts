/**
 * Guards global fetch so every workbench shares the named provider circuits.
 *
 * An open breaker throws ProviderUnavailableError without starting a network
 * call. Success, 4xx (except 429), 5xx, 429, timeouts and transport errors
 * update that provider's health.
 *
 * The wrapper is rebuilt from the current fetch whenever a test or the runtime
 * replaces `globalThis.fetch`, so circuit guarding and workbench metrics never
 * stack into nested proxies.
 */

import { noteCircuitOpen } from "./circuitContext";
import {
  getProviderRegistry,
  ProviderUnavailableError,
  resolveRegisteredProvider,
  type RegisteredProviderId,
} from "./registry";

type FetchLike = (...args: never[]) => unknown;

type MetricsHook = (input: unknown, invoke: () => Promise<unknown>) => Promise<unknown>;

const holder = globalThis as typeof globalThis & {
  __goldenRaccoonProviderFetchRaw?: FetchLike;
  __goldenRaccoonProviderFetchPipeline?: FetchLike;
  __goldenRaccoonProviderFetchMetricsHook?: MetricsHook;
};

async function guardedInvoke(provider: RegisteredProviderId, invoke: () => Promise<unknown>): Promise<unknown> {
  const registry = getProviderRegistry();
  const startedAt = registry.now();
  try {
    registry.acquire(provider);
  } catch {
    noteCircuitOpen(provider);
    throw new ProviderUnavailableError(provider);
  }

  try {
    const result = await invoke();
    const latencyMs = registry.now() - startedAt;
    if (result instanceof Response) registry.observeHttpResult(provider, result.status, latencyMs);
    else registry.success(provider, latencyMs);
    return result;
  } catch (error) {
    registry.failure(provider, registry.now() - startedAt);
    throw error;
  }
}

function invokePipeline(args: unknown[]): Promise<unknown> {
  const raw = holder.__goldenRaccoonProviderFetchRaw;
  if (!raw) return Promise.reject(new Error("Provider fetch pipeline is not installed."));

  const invokeRaw = () => Reflect.apply(raw, globalThis, args) as Promise<unknown>;
  const invokeGuarded = () => {
    let provider: RegisteredProviderId | undefined;
    try {
      provider = resolveRegisteredProvider(args[0]);
    } catch {
      provider = undefined;
    }
    if (!provider) return invokeRaw();
    return guardedInvoke(provider, invokeRaw);
  };

  const hook = holder.__goldenRaccoonProviderFetchMetricsHook;
  if (!hook) return invokeGuarded();
  return hook(args[0], invokeGuarded);
}

function buildPipeline(raw: FetchLike): FetchLike {
  return new Proxy(raw, {
    apply(_target, _thisArg, args) {
      return invokePipeline(args);
    },
  });
}

/** Lets workbench metrics attribute guarded calls without wrapping fetch again. */
export function setProviderFetchMetricsHook(hook: MetricsHook | undefined) {
  holder.__goldenRaccoonProviderFetchMetricsHook = hook;
}

/** Installs or refreshes the single fetch pipeline around the current raw fetch. */
export function ensureProviderFetchGuard() {
  const current = globalThis.fetch as unknown;
  if (typeof current !== "function") return;

  if (holder.__goldenRaccoonProviderFetchPipeline && current === holder.__goldenRaccoonProviderFetchPipeline) {
    return;
  }

  const raw = current as FetchLike;
  const pipeline = buildPipeline(raw);
  holder.__goldenRaccoonProviderFetchRaw = raw;
  holder.__goldenRaccoonProviderFetchPipeline = pipeline;
  globalThis.fetch = pipeline as unknown as typeof fetch;
}
