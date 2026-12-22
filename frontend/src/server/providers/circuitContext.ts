/**
 * Async context for provider-circuit short circuits during a workbench run.
 *
 * Kept separate from workbench metrics so the fetch guard can record an open
 * breaker without importing the metrics layer (which itself installs the guard).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { RegisteredProviderId } from "./registry";

type CircuitRun = { shortCircuited?: RegisteredProviderId };

const holder = globalThis as typeof globalThis & {
  __goldenRaccoonProviderCircuitRun?: AsyncLocalStorage<CircuitRun>;
};

function runContext(): AsyncLocalStorage<CircuitRun> {
  holder.__goldenRaccoonProviderCircuitRun ??= new AsyncLocalStorage<CircuitRun>();
  return holder.__goldenRaccoonProviderCircuitRun;
}

/** Runs `fn` with a fresh circuit-run store so nested workbenches stay isolated. */
export function runWithCircuitContext<T>(fn: () => T): T {
  return runContext().run({}, fn);
}

/** Records that this run hit an open breaker for `provider`. */
export function noteCircuitOpen(provider: RegisteredProviderId): void {
  const store = runContext().getStore();
  if (store && !store.shortCircuited) store.shortCircuited = provider;
}

/** Provider whose breaker short-circuited the current run, if any. */
export function getShortCircuitedProvider(): RegisteredProviderId | undefined {
  return runContext().getStore()?.shortCircuited;
}
