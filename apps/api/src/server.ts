import { createServer } from "node:http";
import { createApp } from "./app.js";
import { buildDeps } from "./bootstrap.js";
import { startJobLoop } from "./jobs/runner.js";

/**
 * API process entrypoint: wires real dependencies, listens, and shuts down gracefully on SIGTERM.
 * RUN_WORKERS=true also runs the job loop in this process (single-instance hosting such as Render's free tier,
 * ADR-015); otherwise jobs run in the separate workers app.
 */
async function main(): Promise<void> {
  const { deps, close } = await buildDeps("api");
  let shuttingDown = false;
  deps.isShuttingDown = () => shuttingDown;

  const server = createServer(createApp(deps));
  server.listen(deps.config.API_PORT, () =>
    deps.logger.info({ port: deps.config.API_PORT }, "api listening"),
  );

  const loop = process.env.RUN_WORKERS === "true" ? startJobLoop(deps) : null;
  if (loop) deps.logger.info("job workers running in-process (RUN_WORKERS=true)");

  // Wake a sleeping analytics service (free hosting) as soon as the API starts, and keep it warm while we are.
  const warm = () =>
    void fetch(`${deps.config.ANALYTICS_URL}/healthz`, {
      signal: AbortSignal.timeout(60_000),
    }).catch(() => undefined);
  warm();
  const warmTimer = setInterval(warm, 10 * 60_000);
  warmTimer.unref();

  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true; // /readyz now returns 503 so the proxy stops routing here
    deps.logger.info({ signal }, "shutdown started: draining");
    const force = setTimeout(() => {
      deps.logger.error("shutdown timed out: forcing exit");
      process.exit(1);
    }, deps.config.SHUTDOWN_TIMEOUT_MS);
    force.unref();
    server.close(async () => {
      await loop?.stop();
      await close();
      deps.logger.info("shutdown complete");
      process.exit(0);
    });
    server.closeIdleConnections();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

// Starts on import: `node dist/server.js`, or render-start.ts importing it after its setup.
main().catch((err: unknown) => {
  // The logger may not exist yet (e.g. config failure), so write a minimal JSON line to stderr.
  process.stderr.write(
    `${JSON.stringify({ level: "fatal", msg: err instanceof Error ? err.message : "startup failed" })}\n`,
  );
  process.exit(1);
});
