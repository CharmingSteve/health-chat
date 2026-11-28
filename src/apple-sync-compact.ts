import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { jsonlToParquet } from "./ingest/parquet.js";
import type { SyncEvent } from "./apple-sync.js";

export const APPLE_SYNC_EVENT_COLUMNS = {
  device_id: "VARCHAR",
  export_id: "VARCHAR",
  schema_version: "DOUBLE",
  generated_at: "VARCHAR",
  received_at: "VARCHAR",
  event_kind: "VARCHAR",
  record_id: "VARCHAR",
  record_kind: "VARCHAR",
  metric_type: "VARCHAR",
  value: "DOUBLE",
  unit: "VARCHAR",
  start_at: "VARCHAR",
  end_at: "VARCHAR",
  source_name: "VARCHAR",
  source_bundle_id: "VARCHAR",
  metadata_json: "VARCHAR",
  activity_type: "VARCHAR",
  duration_seconds: "DOUBLE",
  total_energy_kcal: "DOUBLE",
  active_energy_kcal: "DOUBLE",
  distance_meters: "DOUBLE",
} as const;

export function previousUtcDay(now: Date): string {
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

function isSyncEvent(value: unknown): value is SyncEvent {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return ["device_id", "export_id", "generated_at", "received_at", "event_kind", "record_id", "record_kind"]
    .every((key) => typeof item[key] === "string");
}

export function latestEvents(rows: readonly SyncEvent[]): SyncEvent[] {
  const byRecord = new Map<string, SyncEvent>();
  for (const row of rows) {
    const key = `${row.device_id}\0${row.record_kind}\0${row.record_id}`;
    const current = byRecord.get(key);
    const order = (event: SyncEvent) =>
      `${event.received_at}\0${event.export_id}\0${event.event_kind === "deletion" ? "1" : "0"}`;
    if (!current || order(row) > order(current)) {
      byRecord.set(key, row);
    }
  }
  return [...byRecord.values()];
}

async function listKeys(client: S3Client, bucket: string, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let continuationToken: string | undefined;
  do {
    const result = await client.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ContinuationToken: continuationToken,
    }));
    keys.push(...(result.Contents ?? []).flatMap((object) => object.Key ? [object.Key] : []));
    continuationToken = result.NextContinuationToken;
  } while (continuationToken);
  return keys.filter((key) => key.endsWith(".jsonl"));
}

async function readRows(client: S3Client, bucket: string, key: string): Promise<SyncEvent[]> {
  const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const text = await result.Body?.transformToString("utf8");
  if (text === undefined) throw new Error(`Apple sync object ${key} has no body`);
  const rows: SyncEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const parsed: unknown = JSON.parse(line);
    if (!isSyncEvent(parsed)) throw new Error(`Apple sync object ${key} contains an invalid row`);
    rows.push(parsed);
  }
  return rows;
}

export async function compactAppleSyncDay(options: {
  client: S3Client;
  bucket: string;
  day: string;
}): Promise<{ day: string; source_objects: number; rows: number; output_key: string | null }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.day)) throw new Error("Compaction day must be YYYY-MM-DD");
  const [year = "", month = "", date = ""] = options.day.split("-");
  const prefix = `incoming/apple-sync/production/year=${year}/month=${month}/day=${date}/`;
  const keys = await listKeys(options.client, options.bucket, prefix);
  if (!keys.length) return { day: options.day, source_objects: 0, rows: 0, output_key: null };

  const allRows: SyncEvent[] = [];
  for (const key of keys) allRows.push(...await readRows(options.client, options.bucket, key));
  const rows = latestEvents(allRows);
  if (!rows.length) return { day: options.day, source_objects: keys.length, rows: 0, output_key: null };

  const work = mkdtempSync(join(tmpdir(), "apple-sync-compact-"));
  try {
    const jsonl = join(work, "events.jsonl");
    const parquet = join(work, "events.parquet");
    writeFileSync(jsonl, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    await jsonlToParquet(jsonl, APPLE_SYNC_EVENT_COLUMNS, parquet);
    const outputKey = `warehouse/apple_sync_events/day=${options.day}/data.parquet`;
    await options.client.send(new PutObjectCommand({
      Bucket: options.bucket,
      Key: outputKey,
      Body: readFileSync(parquet),
      ContentType: "application/vnd.apache.parquet",
      ServerSideEncryption: "AES256",
    }));
    await options.client.send(new PutObjectCommand({
      Bucket: options.bucket,
      Key: `ledger/apple-sync-compaction/${options.day}.json`,
      Body: JSON.stringify({
        schema: 1,
        day: options.day,
        run_at: new Date().toISOString(),
        source_objects: keys.length,
        input_rows: allRows.length,
        rows: rows.length,
        output_key: outputKey,
      }),
      ContentType: "application/json",
      ServerSideEncryption: "AES256",
    }));
    return { day: options.day, source_objects: keys.length, rows: rows.length, output_key: outputKey };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

export async function handler(event: { date?: string } = {}): Promise<object> {
  return compactAppleSyncDay({
    client: new S3Client({}),
    bucket: required("TABLES_BUCKET"),
    day: event.date ?? previousUtcDay(new Date()),
  });
}
