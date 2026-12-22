// Single instrumentation layer for research workbenches.
//
// `withWorkbenchMetrics(id, handler)` wraps a workbench entry point (its API
// route handler, or a service function). It records the duration and a
// closed-set outcome of every run, and opens an async context so that outbound
// provider calls made anywhere below it are attributed to that workbench, even
// when several workbenches run concurrently.
//
// Recording is fail-open: a fault in the metrics path never changes the
// workbench result, status code or thrown error. An open provider circuit is
// the exception: the wrapper reports `provider_unavailable` so every workbench
// fails the same way without waiting on another slow timeout.

import { AsyncLocalStorage } from "node:async_hooks";
import { metrics, type Counter, type Histogram } from "@opentelemetry/api";
import {
  classifyHttpOutcome,
  classifyProviderError,
  classifyProviderStatus,
  classifyThrownError,
  type ProviderCallOutcome,
  type WorkbenchOutcome,
} from "./outcome";
import { isProviderName, resolveProviderName, type ProviderName } from "./providers";
import { isWorkbenchId, recordProviderCall, recordWorkbenchRequest, registerWorkbench } from "./store";
import { getShortCircuitedProvider, runWithCircuitContext } from "@/server/providers/circuitContext";
import { ensureProviderFetchGuard, setProviderFetchMetricsHook } from "@/server/providers/fetchGuard";
import { getProviderRegistry, isProviderUnavailableError, type RegisteredProviderId } from "@/server/providers/registry";

/** OpenTelemetry instrument names. Attributes are limited to the allowlist in `metricAttributes`. */
export const WORKBENCH_METRIC_NAMES = {
  requestDuration: "workbench.request.duration",
  requests: "workbench.requests",
  providerCallDuration: "workbench.provider.call.duration",
  providerCalls: "workbench.provider.calls",
} as const;

export const WORKBENCH_METRIC_LABELS = ["workbench.id", "workbench.outcome", "provider.name", "provider.outcome"] as const;

const UNKNOWN_WORKBENCH = "unknown";

type WorkbenchRun = { workbench: string };

const holder = globalThis as typeof globalThis & {
  __goldenRaccoonWorkbenchRun?: AsyncLocalStorage<WorkbenchRun>;
};

// The context and the set of instrumented fetch functions live on globalThis so
// a module reload (dev HMR) keeps attributing calls and never double-wraps.
function runContext(): AsyncLocalStorage<WorkbenchRun> {
  holder.__goldenRaccoonWorkbenchRun ??= new AsyncLocalStorage<WorkbenchRun>();
  return holder.__goldenRaccoonWorkbenchRun;
}

function now() {
  return performance.now();
}

type Instruments = {
  requestDuration: Histogram;
  requests: Counter;
  providerCallDuration: Histogram;
  providerCalls: Counter;
};

// Resolved per call (not cached) so a MeterProvider registered after module
// load is honoured. Without a registered provider these are no-ops.
function instruments(): Instruments {
  const meter = metrics.getMeter("golden-raccoon");
  return {
    requestDuration: meter.createHistogram(WORKBENCH_METRIC_NAMES.requestDuration, { unit: "ms" }),
    requests: meter.createCounter(WORKBENCH_METRIC_NAMES.requests),
    providerCallDuration: meter.createHistogram(WORKBENCH_METRIC_NAMES.providerCallDuration, { unit: "ms" }),
    providerCalls: meter.createCounter(WORKBENCH_METRIC_NAMES.providerCalls),
  };
}

/** Builds the only attribute sets ever attached to workbench metrics. */
export function metricAttributes(input: {
  workbench: string;
  outcome?: WorkbenchOutcome;
  provider?: ProviderName;
  providerOutcome?: ProviderCallOutcome;
}): Record<string, string> {
  const attributes: Record<string, string> = {
    "workbench.id": isWorkbenchId(input.workbench) ? input.workbench : UNKNOWN_WORKBENCH,
  };
  if (input.outcome) attributes["workbench.outcome"] = input.outcome;
  if (input.provider) attributes["provider.name"] = isProviderName(input.provider) ? input.provider : "other";
  if (input.providerOutcome) attributes["provider.outcome"] = input.providerOutcome;
  return attributes;
}

function safely(record: () => void) {
  try {
    record();
  } catch {
    // Metrics must never affect the instrumented call.
  }
}

function recordRequest(workbench: string, outcome: WorkbenchOutcome, durationMs: number) {
  safely(() => {
    recordWorkbenchRequest(workbench, { durationMs, outcome });
    const attributes = metricAttributes({ workbench, outcome });
    const otel = instruments();
    otel.requestDuration.record(durationMs, attributes);
    otel.requests.add(1, attributes);
  });
}

function recordCall(workbench: string, provider: ProviderName, outcome: ProviderCallOutcome, durationMs: number) {
  safely(() => {
    recordProviderCall(workbench, { provider, durationMs, outcome });
    const attributes = metricAttributes({ workbench, provider, providerOutcome: outcome });
    const otel = instruments();
    otel.providerCallDuration.record(durationMs, attributes);
    otel.providerCalls.add(1, attributes);
  });
}

/** Reads the `error` code of a small JSON error body without consuming the response. */
async function readErrorCode(response: Response): Promise<unknown> {
  try {
    if (!response.headers.get("content-type")?.includes("json") || response.bodyUsed) return undefined;
    const body: unknown = await response.clone().json();
    if (!body || typeof body !== "object") return undefined;
    const error = (body as { error?: unknown }).error;
    if (typeof error === "string") return error;
    if (error && typeof error === "object") return (error as { code?: unknown }).code;
    return undefined;
  } catch {
    return undefined;
  }
}

async function classifyResult(result: unknown): Promise<WorkbenchOutcome> {
  if (!(result instanceof Response)) return "success";
  if (result.status < 400) return "success";
  return classifyHttpOutcome(result.status, await readErrorCode(result));
}

/** The workbench whose instrumented run is active on the current async context, if any. */
export function getActiveWorkbench(): string | undefined {
  return runContext().getStore()?.workbench;
}

/**
 * Times an outbound provider call and attributes it to the active workbench.
 * Outside an instrumented run it simply invokes `call`.
 *
 * `fetch` is covered automatically (see `ensureFetchInstrumentation`); use this
 * for transports that do not go through the global `fetch`.
 */
export async function observeProviderCall<T>(
  provider: ProviderName,
  call: () => Promise<T>,
  classify: (result: T) => ProviderCallOutcome = () => "ok",
): Promise<T> {
  const workbench = getActiveWorkbench();
  if (!workbench) return call();

  const startedAt = now();
  let outcome: ProviderCallOutcome = "network_error";
  try {
    const result = await call();
    try {
      outcome = classify(result);
    } catch {
      outcome = "ok";
    }
    return result;
  } catch (error) {
    outcome = classifyProviderError(error);
    throw error;
  } finally {
    recordCall(workbench, provider, outcome, now() - startedAt);
  }
}

/**
 * Wraps the global `fetch` once so provider calls made by workbench code are
 * timed without each workbench opting in. The wrapper is a transparent Proxy:
 * outside an instrumented run it forwards the call untouched, and properties
 * set on `fetch` by the framework or by test doubles stay visible.
 */
export function ensureFetchInstrumentation() {
  setProviderFetchMetricsHook((input, invoke) => {
    if (!getActiveWorkbench()) return invoke();

    let provider: ProviderName = "other";
    try {
      provider = resolveProviderName(input);
    } catch {
      provider = "other";
    }
    return observeProviderCall(provider, invoke, (response) =>
      response instanceof Response ? classifyProviderStatus(response.status) : "ok",
    );
  });
  ensureProviderFetchGuard();
}


function providerUnavailableResponse(provider: RegisteredProviderId) {
  const retryAfter = String(getProviderRegistry().retryAfterSeconds(provider));
  return Response.json(
    {
      error: "provider_unavailable",
      provider,
      message: `${provider} is unavailable because its circuit is open.`,
    },
    { status: 503, headers: { "cache-control": "no-store", "retry-after": retryAfter } },
  );
}

async function normalizeCircuitOpenResult<T>(result: T): Promise<T | Response> {
  const provider = getShortCircuitedProvider();
  if (!provider || !(result instanceof Response) || result.status < 500) return result;

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await result.clone().json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    body = {};
  }

  const retryAfter = String(getProviderRegistry().retryAfterSeconds(provider));
  return Response.json(
    { ...body, error: "provider_unavailable", provider },
    { status: 503, headers: { "cache-control": "no-store", "retry-after": retryAfter } },
  );
}

/**
 * Instruments a workbench entry point.
 *
 * The returned function has the same signature and returns (or throws) exactly
 * what `handler` does. For `Response` results the outcome is derived from the
 * status and the `error` code of a JSON error body; for thrown errors from the
 * typed error `code`; anything else is a success.
 */
export function withWorkbenchMetrics<Args extends unknown[], Result>(
  workbenchId: string,
  handler: (...args: Args) => Promise<Result> | Result,
): (...args: Args) => Promise<Result> {
  const workbench = isWorkbenchId(workbenchId) ? workbenchId : UNKNOWN_WORKBENCH;
  safely(() => registerWorkbench(workbench));

  return async (...args: Args): Promise<Result> => {
    safely(() => {
      ensureProviderFetchGuard();
      ensureFetchInstrumentation();
    });
    const startedAt = now();
    let durationMs: number | undefined;
    let outcome: WorkbenchOutcome = "internal_error";
    try {
      const result = await runWithCircuitContext(() => runContext().run({ workbench }, () => handler(...args)));
      durationMs = now() - startedAt;
      const normalized = await normalizeCircuitOpenResult(result);
      outcome = await classifyResult(normalized).catch(() => "internal_error" as const);
      return normalized as Result;
    } catch (error) {
      durationMs = now() - startedAt;
      if (isProviderUnavailableError(error)) {
        outcome = "provider_error";
        return providerUnavailableResponse(error.provider) as Result;
      }
      outcome = classifyThrownError(error);
      throw error;
    } finally {
      recordRequest(workbench, outcome, durationMs ?? now() - startedAt);
    }
  };
}
