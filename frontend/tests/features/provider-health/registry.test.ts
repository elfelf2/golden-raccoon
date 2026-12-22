import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withWorkbenchMetrics } from "@/server/observability/workbenchMetrics";
import { ensureProviderFetchGuard } from "@/server/providers/fetchGuard";
import {
  backoffDelayMs,
  getProviderRegistry,
  getProviderRegistryHealth,
  ProviderUnavailableError,
  resetProviderRegistryForTests,
  resolveRegisteredProvider,
} from "@/server/providers/registry";

describe("provider registry URL mapping", () => {
  it("maps the shared workbench providers and ignores unrelated hosts", () => {
    expect(resolveRegisteredProvider("https://horizon.stellar.org/ledgers")).toBe("horizon");
    expect(resolveRegisteredProvider("https://horizon-testnet.stellar.org")).toBe("horizon");
    expect(resolveRegisteredProvider("https://soroban-testnet.stellar.org")).toBe("stellar_rpc");
    expect(resolveRegisteredProvider("https://ethereum-sepolia-rpc.publicnode.com")).toBe("evm_rpc");
    expect(resolveRegisteredProvider("https://api.dexscreener.com/latest/dex/search")).toBe("dexscreener");
    expect(resolveRegisteredProvider("https://api.gopluslabs.io/api/v1/token_security/1")).toBe("goplus");
    expect(resolveRegisteredProvider("https://api.github.com/repos/example/example")).toBeUndefined();
  });
});

describe("circuit breaker transitions", () => {
  let now = 0;

  beforeEach(() => {
    now = 1_000;
    resetProviderRegistryForTests({
      failureThreshold: 2,
      openMs: 1_000,
      maxRetries: 0,
      now: () => now,
      sleep: async () => undefined,
      random: () => 0.5,
    });
  });

  it("opens after consecutive failures and fails immediately while open", async () => {
    const registry = getProviderRegistry();
    const operation = vi.fn(async () => {
      throw new Error("timeout");
    });

    await expect(registry.call("horizon", operation)).rejects.toThrow("timeout");
    expect(registry.state("horizon")).toBe("closed");
    await expect(registry.call("horizon", operation)).rejects.toThrow("timeout");
    expect(registry.state("horizon")).toBe("open");
    expect(getProviderRegistryHealth().providers.find((provider) => provider.id === "horizon")?.status).toBe("unavailable");

    operation.mockClear();
    await expect(registry.call("horizon", operation)).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(operation).not.toHaveBeenCalled();
  });

  it("admits one half-open probe after the recovery interval and closes on success", async () => {
    const registry = getProviderRegistry();
    await expect(registry.call("dexscreener", async () => {
      throw new Error("unavailable");
    })).rejects.toThrow("unavailable");
    await expect(registry.call("dexscreener", async () => {
      throw new Error("unavailable");
    })).rejects.toThrow("unavailable");
    expect(registry.state("dexscreener")).toBe("open");

    now += 1_000;
    expect(registry.state("dexscreener")).toBe("half_open");

    await expect(registry.call("dexscreener", async () => "recovered")).resolves.toBe("recovered");
    expect(registry.state("dexscreener")).toBe("closed");
    expect(getProviderRegistryHealth().providers.find((provider) => provider.id === "dexscreener")?.status).toBe("healthy");
  });

  it("reopens when the half-open probe fails", async () => {
    const registry = getProviderRegistry();
    await expect(registry.call("goplus", async () => {
      throw new Error("down");
    })).rejects.toThrow("down");
    await expect(registry.call("goplus", async () => {
      throw new Error("down");
    })).rejects.toThrow("down");

    now += 1_000;
    await expect(registry.call("goplus", async () => {
      throw new Error("still down");
    })).rejects.toThrow("still down");
    expect(registry.state("goplus")).toBe("open");
  });

  it("increases backoff with each retry attempt and honours the delay cap", () => {
    expect(backoffDelayMs(0, { backoffMs: 250, maxRetryDelayMs: 5_000, random: () => 0.5 })).toBe(250);
    expect(backoffDelayMs(1, { backoffMs: 250, maxRetryDelayMs: 5_000, random: () => 0.5 })).toBe(500);
    expect(backoffDelayMs(4, { backoffMs: 250, maxRetryDelayMs: 5_000, random: () => 0.5 })).toBe(4_000);
    expect(backoffDelayMs(8, { backoffMs: 250, maxRetryDelayMs: 5_000, random: () => 0.5 })).toBe(5_000);
    expect(backoffDelayMs(0, { retryAfterMs: 1_200, maxRetryDelayMs: 5_000 })).toBe(1_200);
  });

  it("retries a retryable failure after backoff and then succeeds", async () => {
    const slept: number[] = [];
    resetProviderRegistryForTests({
      failureThreshold: 5,
      openMs: 1_000,
      maxRetries: 2,
      backoffMs: 100,
      now: () => now,
      sleep: async (ms) => {
        slept.push(ms);
      },
      random: () => 0.5,
    });
    const registry = getProviderRegistry();
    const operation = vi.fn()
      .mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce("ok");

    await expect(registry.call("evm_rpc", operation)).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(2);
    expect(slept).toEqual([100]);
    expect(registry.state("evm_rpc")).toBe("closed");
  });
});

describe("shared workbench circuit", () => {
  beforeEach(() => {
    resetProviderRegistryForTests({
      failureThreshold: 2,
      openMs: 30_000,
      maxRetries: 0,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stops repeated slow Horizon calls across workbenches and reports provider_unavailable", async () => {
    const fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return new Response("{}", { status: 503 });
    });
    vi.stubGlobal("fetch", fetchMock);
    ensureProviderFetchGuard();

    const holders = withWorkbenchMetrics("stellar-holders", async () => {
      await fetch("https://horizon.stellar.org/accounts/GABC");
      await fetch("https://horizon.stellar.org/accounts/GDEF");
      return Response.json({ error: "holder_read_failed" }, { status: 500 });
    });
    const supply = withWorkbenchMetrics("circulating-supply", async () => {
      const started = Date.now();
      await fetch("https://horizon.stellar.org/assets");
      return Response.json({ elapsedMs: Date.now() - started, error: "reconciliation_failed" }, { status: 500 });
    });

    await holders();
    expect(getProviderRegistry().state("horizon")).toBe("open");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const started = Date.now();
    const second = await supply();
    const elapsedMs = Date.now() - started;
    const body = await second.json();

    expect(second.status).toBe(503);
    expect(body.error).toBe("provider_unavailable");
    expect(body.provider).toBe("horizon");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(elapsedMs).toBeLessThan(30);
  });

  it("does not open the Horizon circuit for a 404 and leaves other providers available", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("horizon")) return new Response("{}", { status: 404 });
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    ensureProviderFetchGuard();

    const handler = withWorkbenchMetrics("claimable-balances", async () => {
      await fetch("https://horizon.stellar.org/accounts/missing");
      await fetch("https://horizon.stellar.org/accounts/missing");
      await fetch("https://horizon.stellar.org/accounts/missing");
      const rpc = await fetch("https://ethereum-sepolia-rpc.publicnode.com", { method: "POST", body: "{}" });
      return Response.json({ horizon: 404, rpc: rpc.status });
    });

    const response = await handler();
    expect(response.status).toBe(200);
    expect(getProviderRegistry().state("horizon")).toBe("closed");
    expect(getProviderRegistry().state("evm_rpc")).toBe("closed");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
