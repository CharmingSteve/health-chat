import { createHash, timingSafeEqual } from "node:crypto";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";

export const MAX_SYNC_BYTES = 1024 * 1024;
export const MAX_SYNC_RECORDS = 100;

const timestamp = z.iso.datetime({ offset: true });
const identifier = z.string().trim().min(1).max(256);
const deviceId = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
const metadata = z.record(z.string(), z.string());

const metricSchema = z.object({
  id: identifier,
  type: identifier,
  value: z.number().finite(),
  unit: z.string().trim().min(1).max(64),
  start_at: timestamp,
  end_at: timestamp,
  source_name: z.string().trim().min(1).max(256),
  source_bundle_id: z.string().trim().max(256).nullable().optional(),
  metadata,
}).passthrough();

const workoutSchema = z.object({
  id: identifier,
  activity_type: identifier,
  start_at: timestamp,
  end_at: timestamp,
  duration_seconds: z.number().finite().nonnegative(),
  total_energy_kcal: z.number().finite().nonnegative().nullable().optional(),
  active_energy_kcal: z.number().finite().nonnegative().nullable().optional(),
  distance_meters: z.number().finite().nonnegative().nullable().optional(),
  source_name: z.string().trim().min(1).max(256),
  source_bundle_id: z.string().trim().max(256).nullable().optional(),
  metadata,
}).passthrough();

const deletionSchema = z.object({
  id: identifier,
  kind: z.enum(["metric", "workout"]),
}).passthrough();

export const syncPayloadSchema = z.object({
  device_id: deviceId,
  export_id: z.uuid(),
  generated_at: timestamp,
  timezone: z.string().trim().min(1).max(100),
  source: z.literal("ios-healthkit"),
  schema_version: z.union([z.literal(1), z.literal(2)]),
  date_range: z.object({ start: timestamp, end: timestamp }).passthrough(),
  metrics: z.array(metricSchema).max(MAX_SYNC_RECORDS),
  workouts: z.array(workoutSchema).max(MAX_SYNC_RECORDS),
  deletions: z.array(deletionSchema).max(MAX_SYNC_RECORDS).optional().default([]),
}).passthrough().superRefine((payload, context) => {
  if (payload.metrics.length + payload.workouts.length + payload.deletions.length > MAX_SYNC_RECORDS) {
    context.addIssue({
      code: "custom",
      path: ["metrics"],
      message: `A sync batch may contain at most ${MAX_SYNC_RECORDS} records`,
    });
  }
});

export type SyncPayload = z.infer<typeof syncPayloadSchema>;

export interface SyncEvent {
  device_id: string;
  export_id: string;
  schema_version: number;
  generated_at: string;
  received_at: string;
  event_kind: "metric" | "workout" | "deletion";
  record_id: string;
  record_kind: "metric" | "workout";
  metric_type: string | null;
  value: number | null;
  unit: string | null;
  start_at: string | null;
  end_at: string | null;
  source_name: string | null;
  source_bundle_id: string | null;
  metadata_json: string;
  activity_type: string | null;
  duration_seconds: number | null;
  total_energy_kcal: number | null;
  active_energy_kcal: number | null;
  distance_meters: number | null;
}

export type StoreSyncBatch = (payload: SyncPayload, receivedAt: Date) => Promise<{ duplicate: boolean; key: string }>;

function nullable(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function syncEvents(payload: SyncPayload, receivedAt: Date): SyncEvent[] {
  const common = {
    device_id: payload.device_id,
    export_id: payload.export_id,
    schema_version: payload.schema_version,
    generated_at: payload.generated_at,
    received_at: receivedAt.toISOString(),
  };
  const metrics: SyncEvent[] = payload.metrics.map((metric) => ({
    ...common,
    event_kind: "metric",
    record_id: metric.id,
    record_kind: "metric",
    metric_type: metric.type,
    value: metric.value,
    unit: metric.unit,
    start_at: metric.start_at,
    end_at: metric.end_at,
    source_name: metric.source_name,
    source_bundle_id: nullable(metric.source_bundle_id),
    metadata_json: JSON.stringify(metric.metadata),
    activity_type: null,
    duration_seconds: null,
    total_energy_kcal: null,
    active_energy_kcal: null,
    distance_meters: null,
  }));
  const workouts: SyncEvent[] = payload.workouts.map((workout) => ({
    ...common,
    event_kind: "workout",
    record_id: workout.id,
    record_kind: "workout",
    metric_type: null,
    value: null,
    unit: null,
    start_at: workout.start_at,
    end_at: workout.end_at,
    source_name: workout.source_name,
    source_bundle_id: nullable(workout.source_bundle_id),
    metadata_json: JSON.stringify(workout.metadata),
    activity_type: workout.activity_type,
    duration_seconds: workout.duration_seconds,
    total_energy_kcal: workout.total_energy_kcal ?? null,
    active_energy_kcal: workout.active_energy_kcal ?? null,
    distance_meters: workout.distance_meters ?? null,
  }));
  const deletions: SyncEvent[] = payload.deletions.map((deletion) => ({
    ...common,
    event_kind: "deletion",
    record_id: deletion.id,
    record_kind: deletion.kind,
    metric_type: null,
    value: null,
    unit: null,
    start_at: null,
    end_at: null,
    source_name: null,
    source_bundle_id: null,
    metadata_json: "{}",
    activity_type: null,
    duration_seconds: null,
    total_energy_kcal: null,
    active_energy_kcal: null,
    distance_meters: null,
  }));
  return [...metrics, ...workouts, ...deletions];
}

export function validBearerToken(header: string | undefined, accepted: readonly string[]): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const supplied = createHash("sha256").update(header.slice("Bearer ".length).trim()).digest();
  return accepted.some((token) => timingSafeEqual(supplied, createHash("sha256").update(token).digest()));
}

export function syncObjectKey(payload: SyncPayload, receivedAt: Date, environment: "staging" | "production"): string {
  const day = receivedAt.toISOString().slice(0, 10);
  const [year = "", month = "", date = ""] = day.split("-");
  return `incoming/apple-sync/${environment}/year=${year}/month=${month}/day=${date}/device=${payload.device_id}/${payload.export_id}.jsonl`;
}

export function s3SyncStore(
  client: S3Client,
  bucket: string,
  environment: "staging" | "production",
): StoreSyncBatch {
  return async (payload, receivedAt) => {
    const key = syncObjectKey(payload, receivedAt, environment);
    const rows = syncEvents(payload, receivedAt);
    const body = rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : "");
    try {
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: "application/x-ndjson",
        ServerSideEncryption: "AES256",
        IfNoneMatch: "*",
      }));
      return { duplicate: false, key };
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (name === "PreconditionFailed" || status === 412) return { duplicate: true, key };
      throw error;
    }
  };
}
