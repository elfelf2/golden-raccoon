import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { metrics } from "@opentelemetry/api";
import {
  PROVIDER_NAMES,
  WORKBENCH_METRIC_LABELS,
  WORKBENCH_METRICS_LIMITS,
  WORKBENCH_OUTCOMES,
  WORKBENCH_SLO,
  classifyHttpOutcome,
  classifyProviderStatus,
  classifyThrownError,
  getActiveWorkbench,
  getWorkbenchMetricsSnapshot,
  metricAttributes,
  observeProviderCall,
  recordProviderCall,
  recordWorkbenchRequest,
  resetWorkbenchMetricsForTests,
  resolveProviderName,
  withWorkbenchMetrics,
  type WorkbenchOutcome,
} from "../workbenchMetrics";
import { resetProviderRegistryForTests } from "@/server/providers/registry";

const STELLAR_ACCOUNT = "GCO26XZOAAZEMBXUBKOP5Y2D4D3ZNNV65VOKMUDJ5PZJB5F3BFF6IUU6";
const EVM_ACCOUNT = "0x1234567890123456789012345678901234567890";

class TypedError extends Error {
  constructor(public readonly code: string) {
    super(`typed ${code}`);
    this.name = "TypedError";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function rowFor(workbench: string, now?: number) {
  const row = getWorkbenchMetricsSnapshot(now).workbenches.find((entry) => entry.workbench === workbench);
  if (!row) throw new Error(`no row for ${workbench}`);
  return row;
}

function record(workbench: string, outcome: WorkbenchOutcome, durationMs: number, at: number) {
  expect(recordWorkbenchRequest(workbench, { durationMs, outcome }, at)).toBe(true);
}

beforeEach(() => {
  resetWorkbenchMetricsForTests();
  resetProviderRegistryForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  metrics.disable();
});

describe("withWorkbenchMetrics", () => {
  it("records the duration and a success outcome without changing the result", async () => {
    const handler = withWorkbenchMetrics("clmm-positions", async (value: number) => {
      await sleep(30);
      return { doubled: value * 2 };
    });

    await expect(handler(21)).resolves.toEqual({ doubled: 42 });

    const row = rowFor("clmm-positions");
    expect(row.requests).toBe(1);
    expect(row.outcomes.success).toBe(1);
    expect(row.p95LatencyMs).toBeGreaterThanOrEqual(25);
    expect(row.p95LatencyMs).toBeLessThan(5_000);
  });

  it("lists a wrapped workbench with no data before it serves a request", () => {
    withWorkbenchMetrics("quorum-map", async () => "ok");
    const row = rowFor("quorum-map");
    expect(row).toMatchObject({ requests: 0, p95LatencyMs: null, errorRate: null, status: "no_data" });
  });

  it.each([
    ["2xx response", () => Response.json({ report: {} }), "success"],
    ["validation error", () => Response.json({ error: "invalid_request" }, { status: 400 }), "client_error"],
    ["not found", () => Response.json({ error: "not_found" }, { status: 404 }), "client_error"],
    ["oversized payload", () => Response.json({ error: "payload_too_large" }, { status: 413 }), "client_error"],
    ["route rate limit", () => Response.json({ error: "rate_limited" }, { status: 429 }), "rate_limited"],
    ["typed timeout mapped to 400", () => Response.json({ error: "timeout" }, { status: 400 }), "timeout"],
    ["gateway timeout", () => new Response(null, { status: 504 }), "timeout"],
    ["typed provider failure mapped to 400", () => Response.json({ error: "provider_unavailable" }, { status: 400 }), "provider_error"],
    ["unavailable report", () => Response.json({ report: { state: "unavailable" } }, { status: 503 }), "provider_error"],
    ["nested error code", () => Response.json({ error: { code: "provider_timeout" } }, { status: 500 }), "timeout"],
    ["unexpected failure", () => Response.json({ error: "clmm_positions_failed" }, { status: 500 }), "internal_error"],
  ] as const)("classifies a %s", async (_label, respond, expected) => {
    const handler = withWorkbenchMetrics("clmm-positions", async () => respond());
    const response = await handler();

    expect(rowFor("clmm-positions").outcomes[expected]).toBe(1);
    // The response handed back to the caller is untouched and still readable.
    expect(response.bodyUsed).toBe(false);
    await response.text();
  });

  it.each([
    ["typed timeout", () => new TypedError("timeout"), "timeout"],
    ["abort timeout", () => new DOMException("timed out", "TimeoutError"), "timeout"],
    ["typed provider failure", () => new TypedError("provider_unavailable"), "provider_error"],
    ["typed validation error", () => new TypedError("invalid_request"), "client_error"],
    ["typed size limit", () => new TypedError("response_too_large"), "client_error"],
    ["untyped error", () => new Error("boom"), "internal_error"],
  ] as const)("classifies a thrown %s and rethrows it", async (_label, makeError, expected) => {
    const error = makeError();
    const handler = withWorkbenchMetrics("clmm-positions", async () => {
      throw error;
    });

    await expect(handler()).rejects.toBe(error);
    expect(rowFor("clmm-positions").outcomes[expected]).toBe(1);
    expect(classifyThrownError(error)).toBe(expected);
  });

  it("keeps client-caused outcomes out of the error rate", async () => {
    const responses = [
      Response.json({ error: "invalid_request" }, { status: 400 }),
      Response.json({ error: "rate_limited" }, { status: 429 }),
      Response.json({ report: {} }),
      Response.json({ error: "provider_unavailable" }, { status: 503 }),
    ];
    const handler = withWorkbenchMetrics("fee-analysis", async () => responses.shift() as Response);
    for (let index = 0; index < 4; index += 1) await handler();

    const row = rowFor("fee-analysis");
    expect(row.requests).toBe(4);
    expect(row.eligibleRequests).toBe(2);
    expect(row.failures).toBe(1);
    expect(row.errorRate).toBe(50);
  });

  it("falls back to a fixed id when the workbench id is not a slug", async () => {
    await withWorkbenchMetrics(STELLAR_ACCOUNT, async () => "ok")();
    const snapshot = getWorkbenchMetricsSnapshot();
    expect(snapshot.workbenches.map((row) => row.workbench)).toEqual(["unknown"]);
    expect(JSON.stringify(snapshot)).not.toContain(STELLAR_ACCOUNT);
  });
});

describe("provider call attribution", () => {
  it("attributes fetch calls to the workbench that made them, including concurrent runs", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      await sleep(url.includes("horizon") ? 30 : 5);
      return new Response("{}", { status: url.includes("fail") ? 503 : 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const holders = withWorkbenchMetrics("stellar-holders", async () => {
      await fetch(`https://horizon.stellar.org/accounts/${STELLAR_ACCOUNT}`);
      await sleep(10);
      await fetch("https://horizon.stellar.org/fail");
      return getActiveWorkbench();
    });
    const proxies = withWorkbenchMetrics("proxy-inspector", async () => {
      await Promise.all([
        fetch("https://ethereum-sepolia-rpc.publicnode.com", { method: "POST", body: "{}" }),
        fetch("https://api.github.com/repos/example/example"),
      ]);
      await sleep(20);
      await fetch("https://ethereum-sepolia-rpc.publicnode.com", { method: "POST", body: "{}" });
      return getActiveWorkbench();
    });

    await expect(Promise.all([holders(), proxies(), holders()])).resolves.toEqual([
      "stellar-holders",
      "proxy-inspector",
      "stellar-holders",
    ]);

    // A call outside any instrumented run is forwarded but not attributed.
    await fetch("https://horizon.stellar.org/ledgers");
    expect(getActiveWorkbench()).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(8);

    const holdersRow = rowFor("stellar-holders");
    expect(holdersRow.providers).toHaveLength(1);
    expect(holdersRow.providers[0]).toMatchObject({ provider: "stellar_horizon", calls: 4, failures: 2, errorRate: 50 });
    expect(holdersRow.providers[0].outcomes).toMatchObject({ ok: 2, http_5xx: 2 });
    expect(holdersRow.providers[0].p95LatencyMs).toBeGreaterThanOrEqual(25);

    const proxyRow = rowFor("proxy-inspector");
    expect(Object.fromEntries(proxyRow.providers.map((entry) => [entry.provider, entry.calls]))).toEqual({
      evm_rpc: 2,
      github: 1,
    });
  });

  it("passes fetch arguments and results through unchanged and survives a re-stubbed fetch", async () => {
    const first = vi.fn(async () => new Response("first"));
    vi.stubGlobal("fetch", first);
    const init = { method: "POST", body: "{}" };
    const handler = withWorkbenchMetrics("fee-analysis", async () => (await fetch("https://rdap.org/domain/example.org", init)).text());

    await expect(handler()).resolves.toBe("first");
    expect(first).toHaveBeenCalledWith("https://rdap.org/domain/example.org", init);

    const second = vi.fn(async () => new Response("second"));
    vi.stubGlobal("fetch", second);
    await expect(handler()).resolves.toBe("second");
    await expect(handler()).resolves.toBe("second");

    // One record per call: the wrapper is installed once per fetch function, never stacked.
    expect(second).toHaveBeenCalledTimes(2);
    expect(rowFor("fee-analysis").providers).toEqual([expect.objectContaining({ provider: "rdap", calls: 3 })]);
  });

  it("records timeouts and network errors and rethrows the provider error", async () => {
    const timeout = new DOMException("timed out", "TimeoutError");
    const network = new TypeError("fetch failed");
    const failures: unknown[] = [timeout, network];
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw failures.shift();
    }));

    const handler = withWorkbenchMetrics("toml-health", async () => {
      await expect(fetch("https://crt.sh/?q=example.org")).rejects.toBe(timeout);
      await expect(fetch("https://crt.sh/?q=example.org")).rejects.toBe(network);
      return "done";
    });
    await handler();

    expect(rowFor("toml-health").providers[0]).toMatchObject({
      provider: "certificate_transparency",
      calls: 2,
      failures: 2,
      outcomes: expect.objectContaining({ timeout: 1, network_error: 1 }),
    });
  });

  it("times non-fetch transports through observeProviderCall and does not count a 4xx as a provider failure", async () => {
    const handler = withWorkbenchMetrics("toml-health", async () =>
      observeProviderCall("public_https", async () => ({ status: 404 }), (result) => classifyProviderStatus(result.status)),
    );
    await expect(handler()).resolves.toEqual({ status: 404 });
    await expect(observeProviderCall("public_https", async () => "outside")).resolves.toBe("outside");

    expect(rowFor("toml-health").providers).toEqual([
      expect.objectContaining({ provider: "public_https", calls: 1, failures: 0, errorRate: 0 }),
    ]);
  });
});

describe("redaction and label allowlist", () => {
  it("never keeps addresses, hosts or query inputs from provider URLs", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    const handler = withWorkbenchMetrics("domain-lookalike", async () => {
      await fetch(`https://horizon.stellar.org/accounts/${STELLAR_ACCOUNT}?asset=USDC-${STELLAR_ACCOUNT}`);
      await fetch(`https://user-supplied.example/.well-known/stellar.toml?wallet=${EVM_ACCOUNT}&token=sk_live_secret`);
      await fetch(new URL(`https://rpc.example.org/${EVM_ACCOUNT}`));
      return Response.json({ error: "invalid_request", message: `bad ${EVM_ACCOUNT}` }, { status: 400 });
    });
    await handler();

    const serialized = JSON.stringify(getWorkbenchMetricsSnapshot());
    for (const secret of [STELLAR_ACCOUNT, EVM_ACCOUNT, "user-supplied.example", "USDC", "sk_live_secret", "rpc.example.org"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(rowFor("domain-lookalike").providers.map((entry) => entry.provider).sort()).toEqual(["evm_rpc", "other", "stellar_horizon"]);
  });

  it("resolves provider names to a closed set", () => {
    expect(resolveProviderName("https://horizon-testnet.stellar.org/accounts/x")).toBe("stellar_horizon");
    expect(resolveProviderName("https://soroban-testnet.stellar.org")).toBe("stellar_rpc");
    expect(resolveProviderName("https://mainnet.sorobanrpc.com")).toBe("stellar_rpc");
    expect(resolveProviderName(new URL("https://registry.npmjs.org/pkg"))).toBe("package_registry");
    expect(resolveProviderName(new Request("https://iris-api.circle.com/v1"))).toBe("circle");
    expect(resolveProviderName("https://attacker-controlled.example/path")).toBe("other");
    expect(resolveProviderName("not a url")).toBe("other");
    expect(resolveProviderName(undefined)).toBe("other");
    for (const input of ["https://horizon.stellar.org", "https://x.example", 42]) {
      expect(PROVIDER_NAMES).toContain(resolveProviderName(input));
    }
  });

  it("only emits allowlisted metric attributes with bounded values", () => {
    const attributes = metricAttributes({
      workbench: `clmm-positions/${EVM_ACCOUNT}`,
      outcome: "success",
      provider: "https://user-supplied.example" as never,
      providerOutcome: "ok",
    });
    expect(Object.keys(attributes).every((key) => (WORKBENCH_METRIC_LABELS as readonly string[]).includes(key))).toBe(true);
    expect(attributes).toEqual({
      "workbench.id": "unknown",
      "workbench.outcome": "success",
      "provider.name": "other",
      "provider.outcome": "ok",
    });
  });

  it("exports OpenTelemetry measurements with allowlisted attributes only", async () => {
    const recorded: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const instrument = (name: string) => ({
      record: (_value: number, attributes: Record<string, unknown>) => recorded.push({ name, attributes }),
      add: (_value: number, attributes: Record<string, unknown>) => recorded.push({ name, attributes }),
    });
    metrics.setGlobalMeterProvider({
      getMeter: () => ({ createHistogram: instrument, createCounter: instrument }),
    } as never);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));

    await withWorkbenchMetrics("fee-analysis", async () => {
      await fetch(`https://horizon.stellar.org/accounts/${STELLAR_ACCOUNT}`);
      return Response.json({ ok: true });
    })();

    expect(recorded.map((entry) => entry.name).sort()).toEqual([
      "workbench.provider.call.duration",
      "workbench.provider.calls",
      "workbench.request.duration",
      "workbench.requests",
    ]);
    for (const entry of recorded) {
      expect(Object.keys(entry.attributes).every((key) => (WORKBENCH_METRIC_LABELS as readonly string[]).includes(key))).toBe(true);
      expect(JSON.stringify(entry.attributes)).not.toContain(STELLAR_ACCOUNT);
    }
    expect(recorded.find((entry) => entry.name === "workbench.provider.calls")?.attributes).toEqual({
      "workbench.id": "fee-analysis",
      "provider.name": "stellar_horizon",
      "provider.outcome": "ok",
    });
  });

  it("rejects samples that would widen label cardinality", () => {
    expect(recordWorkbenchRequest(EVM_ACCOUNT, { durationMs: 10, outcome: "success" })).toBe(false);
    expect(recordWorkbenchRequest("fee-analysis", { durationMs: 10, outcome: "weird" as never })).toBe(false);
    expect(recordWorkbenchRequest("fee-analysis", { durationMs: Number.NaN, outcome: "success" })).toBe(false);
    expect(recordProviderCall("fee-analysis", { provider: "evil.example" as never, durationMs: 1, outcome: "ok" })).toBe(false);

    for (let index = 0; index < WORKBENCH_METRICS_LIMITS.maxWorkbenches + 10; index += 1) {
      recordWorkbenchRequest(`workbench-${index}`, { durationMs: 1, outcome: "success" });
    }
    const snapshot = getWorkbenchMetricsSnapshot();
    expect(snapshot.workbenches).toHaveLength(WORKBENCH_METRICS_LIMITS.maxWorkbenches);
    expect(snapshot.droppedSamples).toBe(4 + 11);
  });
});

describe("aggregation", () => {
  const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

  it("computes nearest-rank p50 and p95 on known samples", () => {
    for (let ms = 1; ms <= 100; ms += 1) record("fee-analysis", "success", ms, T0);
    // Shuffled input: 20 samples 10..200, p95 is the 19th smallest (ceil(0.95 * 20) = 19).
    for (const ms of [200, 10, 190, 20, 180, 30, 170, 40, 160, 50, 150, 60, 140, 70, 130, 80, 120, 90, 110, 100]) {
      record("path-payment", "success", ms, T0);
    }

    expect(rowFor("fee-analysis", T0)).toMatchObject({ p50LatencyMs: 50, p95LatencyMs: 95, errorRate: 0, status: "healthy" });
    expect(rowFor("path-payment", T0)).toMatchObject({ p50LatencyMs: 100, p95LatencyMs: 190 });
  });

  it("reports the error rate over eligible requests and flags an availability breach", () => {
    for (let index = 0; index < 97; index += 1) record("fee-analysis", "success", 100, T0);
    record("fee-analysis", "provider_error", 100, T0);
    record("fee-analysis", "timeout", 100, T0);
    record("fee-analysis", "internal_error", 100, T0);
    for (let index = 0; index < 50; index += 1) record("fee-analysis", "client_error", 5, T0);

    const row = rowFor("fee-analysis", T0);
    expect(row).toMatchObject({ requests: 150, eligibleRequests: 100, failures: 3, errorRate: 3, status: "breaching" });
    expect(row.breaches).toEqual(["error_rate"]);
    expect(row.slo).toMatchObject({ sli: 97, burnRateLong: 3, burnRateShort: 3, availabilityEvaluated: true });
    // Fast client errors are not part of the latency population either.
    expect(row.p50LatencyMs).toBe(100);
  });

  it("flags a latency breach once enough samples exist", () => {
    for (let index = 0; index < 100; index += 1) {
      record("fee-analysis", "success", index < 90 ? 200 : WORKBENCH_SLO.latencyP95TargetMs + 1_000, T0);
    }
    const row = rowFor("fee-analysis", T0);
    expect(row.p95LatencyMs).toBe(6_000);
    expect(row).toMatchObject({ status: "breaching", breaches: ["latency_p95"], errorRate: 0 });
  });

  it("reports low sample counts without judging them", () => {
    record("fee-analysis", "internal_error", 9_000, T0);
    record("fee-analysis", "success", 100, T0);

    const row = rowFor("fee-analysis", T0);
    expect(row).toMatchObject({ errorRate: 50, p95LatencyMs: 9_000, status: "insufficient_data", breaches: [] });
    expect(row.slo).toMatchObject({ sli: null, burnRateLong: null, availabilityEvaluated: false, latencyEvaluated: false });
  });

  it("expires samples that leave the rolling window", () => {
    record("fee-analysis", "internal_error", 900, T0);
    recordProviderCall("fee-analysis", { provider: "stellar_horizon", durationMs: 50, outcome: "http_5xx" }, T0);
    record("fee-analysis", "success", 100, T0 + 30 * 60_000);

    const inside = rowFor("fee-analysis", T0 + WORKBENCH_METRICS_LIMITS.windowMs);
    expect(inside).toMatchObject({ requests: 2, errorRate: 50 });
    expect(inside.providers).toHaveLength(1);

    const afterFirstExpired = rowFor("fee-analysis", T0 + WORKBENCH_METRICS_LIMITS.windowMs + 1);
    expect(afterFirstExpired).toMatchObject({ requests: 1, errorRate: 0, p95LatencyMs: 100 });
    expect(afterFirstExpired.providers).toEqual([]);
  });

  it("returns no data, not zero, for an empty window", () => {
    record("fee-analysis", "success", 100, T0);

    const row = rowFor("fee-analysis", T0 + 2 * WORKBENCH_METRICS_LIMITS.windowMs);
    expect(row).toMatchObject({
      requests: 0,
      eligibleRequests: 0,
      p50LatencyMs: null,
      p95LatencyMs: null,
      errorRate: null,
      status: "no_data",
    });
    expect(Object.values(row.outcomes).every((count) => count === 0)).toBe(true);
    expect(Object.keys(row.outcomes)).toEqual([...WORKBENCH_OUTCOMES]);

    record("path-payment", "client_error", 5, T0);
    expect(rowFor("path-payment", T0)).toMatchObject({ requests: 1, errorRate: null, p95LatencyMs: null, status: "insufficient_data" });
  });

  it("uses the short window for the fast burn rate", () => {
    for (let index = 0; index < 100; index += 1) record("fee-analysis", "internal_error", 100, T0);
    const later = T0 + 20 * 60_000;
    for (let index = 0; index < 100; index += 1) record("fee-analysis", "success", 100, later);

    const row = rowFor("fee-analysis", later);
    expect(row.errorRate).toBe(50);
    expect(row.slo.burnRateLong).toBe(50);
    expect(row.slo.burnRateShort).toBe(0);
  });

  it("keeps only the newest samples per workbench", () => {
    const cap = WORKBENCH_METRICS_LIMITS.maxRequestSamplesPerWorkbench;
    for (let index = 0; index < cap + 25; index += 1) record("fee-analysis", index < 25 ? "internal_error" : "success", 100, T0 + index);
    expect(rowFor("fee-analysis", T0 + cap + 25)).toMatchObject({ requests: cap, failures: 0 });
  });

  it("orders workbenches worst first", () => {
    for (let index = 0; index < 100; index += 1) record("healthy-one", "success", 100, T0);
    for (let index = 0; index < 100; index += 1) record("breaching-one", index < 10 ? "timeout" : "success", 100, T0);
    for (let index = 0; index < 100; index += 1) record("breaching-two", index < 40 ? "timeout" : "success", 100, T0);
    record("low-sample", "internal_error", 100, T0);
    withWorkbenchMetrics("never-called", async () => "ok");

    const snapshot = getWorkbenchMetricsSnapshot(T0);
    expect(snapshot.workbenches.map((row) => row.workbench)).toEqual([
      "breaching-two",
      "breaching-one",
      "low-sample",
      "healthy-one",
      "never-called",
    ]);
    expect(snapshot).toMatchObject({ scope: "instance", windowMinutes: 60, shortWindowMinutes: 5, percentileMethod: "nearest-rank" });
  });

  it("classifies HTTP statuses without an error code", () => {
    expect(classifyHttpOutcome(200)).toBe("success");
    expect(classifyHttpOutcome(401)).toBe("client_error");
    expect(classifyHttpOutcome(408)).toBe("timeout");
    expect(classifyHttpOutcome(502)).toBe("provider_error");
    expect(classifyHttpOutcome(500)).toBe("internal_error");
    expect(classifyHttpOutcome(500, "inventory_unavailable")).toBe("provider_error");
  });
});
