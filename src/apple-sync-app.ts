import { Hono } from "hono";
import { MAX_SYNC_BYTES, syncPayloadSchema, validBearerToken, type StoreSyncBatch } from "./apple-sync.js";

export interface AppleSyncAppDeps {
  tokens: () => Promise<readonly string[]>;
  store: StoreSyncBatch;
  now?: () => Date;
}

export function createAppleSyncApp(deps: AppleSyncAppDeps): Hono {
  const app = new Hono();

  app.use("*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.post("/api/apple-health/sync", async (c) => {
    let tokens: readonly string[];
    try {
      tokens = await deps.tokens();
    } catch (error) {
      console.error("Apple sync authentication unavailable", error instanceof Error ? error.name : "unknown");
      return c.json({ error: "Service unavailable" }, 503);
    }
    if (!validBearerToken(c.req.header("Authorization"), tokens)) {
      return c.json({ error: "Authentication required" }, 401);
    }

    const contentLength = c.req.header("Content-Length");
    if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_SYNC_BYTES)) {
      return c.json({ error: "Payload is too large" }, 413);
    }
    const contentType = c.req.header("Content-Type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      return c.json({ error: "Content-Type must be application/json" }, 415);
    }

    let raw: string;
    try {
      raw = await c.req.text();
    } catch {
      return c.json({ error: "Payload could not be read" }, 400);
    }
    if (Buffer.byteLength(raw, "utf8") > MAX_SYNC_BYTES) return c.json({ error: "Payload is too large" }, 413);

    let payload;
    try {
      payload = syncPayloadSchema.parse(JSON.parse(raw));
    } catch {
      return c.json({ error: "Invalid HealthSync payload" }, 400);
    }
    if (c.req.header("X-Device-Id") !== payload.device_id) {
      return c.json({ error: "Device ID does not match payload" }, 400);
    }
    const receivedAt = (deps.now ?? (() => new Date()))();
    try {
      const stored = await deps.store(payload, receivedAt);
      const recordCount = payload.metrics.length + payload.workouts.length;
      return c.json({
        ok: true,
        received: stored.duplicate ? 0 : recordCount,
        duplicates: stored.duplicate ? recordCount : 0,
        deleted: stored.duplicate ? 0 : payload.deletions.length,
      }, stored.duplicate ? 200 : 202);
    } catch (error) {
      console.error("Apple sync write failed", error instanceof Error ? error.name : "unknown");
      return c.json({ error: "Sync could not be stored. Retry later." }, 503);
    }
  });

  app.notFound((c) => c.json({ error: "Not found" }, 404));
  app.onError((error, c) => {
    console.error("Apple sync unhandled error", error instanceof Error ? error.name : "unknown");
    return c.json({ error: "Internal error" }, 500);
  });
  return app;
}
