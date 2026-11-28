import { describe, expect, it } from "vitest";
import { createAppleSyncApp } from "../src/apple-sync-app.js";
import {
  syncEvents,
  syncObjectKey,
  syncPayloadSchema,
  validBearerToken,
  type SyncPayload,
} from "../src/apple-sync.js";
import { latestEvents, previousUtcDay } from "../src/apple-sync-compact.js";

const PAYLOAD = {
  device_id: "phone-123",
  export_id: "10000000-0000-4000-8000-000000000001",
  generated_at: "2026-11-28T20:00:00.000Z",
  timezone: "Asia/Jerusalem",
  source: "ios-healthkit",
  schema_version: 2,
  date_range: {
    start: "2026-11-27T22:00:00.000Z",
    end: "2026-11-28T22:00:00.000Z",
  },
  metrics: [{
    id: "healthkit:metric-1",
    type: "hrv_sdnn",
    value: 52.4,
    unit: "ms",
    start_at: "2026-11-28T02:00:00.000Z",
    end_at: "2026-11-28T02:05:00.000Z",
    source_name: "Apple Watch",
    source_bundle_id: "com.apple.health",
    metadata: { aggregation: "daily" },
  }],
  workouts: [{
    id: "healthkit:workout-1",
    activity_type: "running",
    start_at: "2026-11-28T18:00:00.000Z",
    end_at: "2026-11-28T18:30:00.000Z",
    duration_seconds: 1800,
    total_energy_kcal: 280,
    active_energy_kcal: 240,
    distance_meters: 5000,
    source_name: "Workout",
    metadata: {},
  }],
  deletions: [{ id: "healthkit:old", kind: "metric" }],
};

function request(body: unknown = PAYLOAD, authorization = "Bearer correct", device = "phone-123"): Request {
  return new Request("https://example.test/api/apple-health/sync", {
    method: "POST",
    headers: {
      "Authorization": authorization,
      "Content-Type": "application/json",
      "X-Device-Id": device,
    },
    body: JSON.stringify(body),
  });
}

describe("HealthSync authentication", () => {
  it("compares bearer tokens without accepting a missing or partial token", () => {
    expect(validBearerToken("Bearer correct", ["correct"])).toBe(true);
    expect(validBearerToken("Bearer correct", ["wrong", "correct"])).toBe(true);
    expect(validBearerToken("correct", ["correct"])).toBe(false);
    expect(validBearerToken(undefined, ["correct"])).toBe(false);
  });

  it("rejects an invalid token before parsing or storing a payload", async () => {
    let stored = false;
    const app = createAppleSyncApp({
      tokens: async () => ["correct"],
      store: async () => { stored = true; return { duplicate: false, key: "x" }; },
    });
    const response = await app.request(request({ bad: true }, "Bearer wrong"));
    expect(response.status).toBe(401);
    expect(stored).toBe(false);
  });
});

describe("HealthSync receiver", () => {
  it("accepts a valid v2 batch and reports metric, workout, and deletion counts", async () => {
    let saved;
    const app = createAppleSyncApp({
      tokens: async () => ["correct"],
      now: () => new Date("2026-11-28T20:01:00.000Z"),
      store: async (payload) => {
        saved = payload;
        return { duplicate: false, key: "saved" };
      },
    });
    const response = await app.request(request());
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ ok: true, received: 2, duplicates: 0, deleted: 1 });
    expect(saved).toMatchObject({ export_id: PAYLOAD.export_id, schema_version: 2 });
  });

  it("returns duplicate counts for the idempotent retry of an export", async () => {
    const app = createAppleSyncApp({
      tokens: async () => ["correct"],
      store: async () => ({ duplicate: true, key: "existing" }),
    });
    const response = await app.request(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, received: 0, duplicates: 2, deleted: 0 });
  });

  it("rejects mismatched device IDs, invalid schemas, and over-limit batches", async () => {
    const app = createAppleSyncApp({
      tokens: async () => ["correct"],
      store: async () => ({ duplicate: false, key: "saved" }),
    });
    expect((await app.request(request(PAYLOAD, "Bearer correct", "other-device"))).status).toBe(400);
    expect((await app.request(request({ ...PAYLOAD, schema_version: 9 }))).status).toBe(400);
    const overLimit = {
      ...PAYLOAD,
      metrics: Array.from({ length: 101 }, (_, index) => ({ ...PAYLOAD.metrics[0], id: `healthkit:${index}` })),
    };
    expect((await app.request(request(overLimit))).status).toBe(400);
  });

  it("returns 503, not a success-shaped response, when storage fails", async () => {
    const app = createAppleSyncApp({
      tokens: async () => ["correct"],
      store: async () => { throw new Error("S3 unavailable"); },
    });
    const response = await app.request(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Sync could not be stored. Retry later." });
  });
});

describe("Apple Sync normalization", () => {
  const payload = syncPayloadSchema.parse(PAYLOAD) as SyncPayload;

  it("writes one normalized row per metric, workout, and deletion", () => {
    const rows = syncEvents(payload, new Date("2026-11-28T20:01:00.000Z"));
    expect(rows.map((row) => row.event_kind)).toEqual(["metric", "workout", "deletion"]);
    expect(rows[0]).toMatchObject({
      record_id: "healthkit:metric-1",
      record_kind: "metric",
      metric_type: "hrv_sdnn",
      received_at: "2026-11-28T20:01:00.000Z",
    });
    expect(rows[2]).toMatchObject({ record_kind: "metric", event_kind: "deletion" });
  });

  it("uses production and staging paths so staging cannot enter production queries", () => {
    expect(syncObjectKey(payload, new Date("2026-11-28T20:01:00.000Z"), "production"))
      .toContain("/production/year=2026/month=11/day=28/");
    expect(syncObjectKey(payload, new Date("2026-11-28T20:01:00.000Z"), "staging"))
      .toContain("/staging/year=2026/month=11/day=28/");
  });

  it("keeps only the newest record revision while retaining deletion tombstones", () => {
    const rows = syncEvents(payload, new Date("2026-11-28T20:01:00.000Z"));
    const deletion = { ...rows[2]!, received_at: "2026-11-28T21:00:00.000Z", record_id: "healthkit:metric-1" };
    expect(latestEvents([rows[0]!, deletion])).toEqual([deletion]);
  });

  it("compacts the previous UTC day across month boundaries", () => {
    expect(previousUtcDay(new Date("2026-12-01T00:10:00.000Z"))).toBe("2026-11-30");
  });
});
