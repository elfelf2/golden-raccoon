export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initializeTracing } = await import("@/server/observability/tracing/setup");
    await initializeTracing();
    const { ensureProviderFetchGuard } = await import("@/server/providers/fetchGuard");
    ensureProviderFetchGuard();
  }
}
