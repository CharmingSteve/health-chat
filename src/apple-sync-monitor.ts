import { DeleteObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";

const ALERT_HOURS = 36;
const ALERT_TIME_ZONE = "Asia/Jerusalem";
const INTAKE_PREFIX = "incoming/apple-sync/production/";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

export function localCalendarState(now: Date): { day: string; weekday: string } {
  const weekday = new Intl.DateTimeFormat("en-US", {
    timeZone: ALERT_TIME_ZONE,
    weekday: "long",
  }).format(now);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: ALERT_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value;
  const day = `${value("year")}-${value("month")}-${value("day")}`;
  return { day, weekday };
}

export function shouldSkipAlert(now: Date): boolean {
  const { weekday } = localCalendarState(now);
  return weekday === "Friday" || weekday === "Saturday";
}

export function intakeIsStale(lastArrival: Date | null, now: Date): boolean {
  if (!lastArrival) return true;
  return now.getTime() - lastArrival.getTime() > ALERT_HOURS * 60 * 60 * 1000;
}

function utcDay(now: Date, offset: number): string {
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function dayPrefix(day: string): string {
  const [year, month, date] = day.split("-");
  return `${INTAKE_PREFIX}year=${year}/month=${month}/day=${date}/`;
}

async function newestArrival(client: S3Client, bucket: string, now: Date): Promise<Date | null> {
  let newest: Date | null = null;
  for (const dayOffset of [0, -1, -2]) {
    let continuationToken: string | undefined;
    do {
      const result = await client.send(new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: dayPrefix(utcDay(now, dayOffset)),
        ContinuationToken: continuationToken,
      }));
      for (const object of result.Contents ?? []) {
        if (!object.Key?.endsWith(".jsonl") || !object.LastModified) continue;
        if (!newest || object.LastModified > newest) newest = object.LastModified;
      }
      continuationToken = result.NextContinuationToken;
    } while (continuationToken);
  }
  return newest;
}

async function alertAlreadySent(client: S3Client, bucket: string, key: string): Promise<boolean> {
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 404 || (error instanceof Error && error.name === "NotFound")) return false;
    throw error;
  }
}

async function reserveDailyAlert(client: S3Client, bucket: string, key: string, now: Date): Promise<boolean> {
  try {
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: JSON.stringify({ sent_at: now.toISOString() }),
      ContentType: "application/json",
      ServerSideEncryption: "AES256",
      IfNoneMatch: "*",
    }));
    return true;
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 412 || (error instanceof Error && error.name === "PreconditionFailed")) return false;
    throw error;
  }
}

export async function checkAppleSyncFreshness(options: {
  s3?: S3Client;
  sns?: SNSClient;
  bucket: string;
  topicArn: string;
  now?: Date;
}): Promise<"quiet-day" | "fresh" | "already-sent" | "alerted"> {
  const now = options.now ?? new Date();
  if (shouldSkipAlert(now)) return "quiet-day";
  const s3 = options.s3 ?? new S3Client({});
  const lastArrival = await newestArrival(s3, options.bucket, now);
  if (!intakeIsStale(lastArrival, now)) return "fresh";

  const { day } = localCalendarState(now);
  const alertKey = `ledger/apple-sync-alerts/${day}.json`;
  if (await alertAlreadySent(s3, options.bucket, alertKey)) return "already-sent";
  if (!await reserveDailyAlert(s3, options.bucket, alertKey, now)) return "already-sent";

  const sns = options.sns ?? new SNSClient({});
  const age = lastArrival
    ? `${Math.floor((now.getTime() - lastArrival.getTime()) / 3_600_000)} hours ago`
    : "never observed";
  try {
    await sns.send(new PublishCommand({
      TopicArn: options.topicArn,
      Subject: "HealthSync: no recent Apple Health data",
      Message: [
        "No HealthSync batch has arrived in the last 36 hours.",
        `Last successful arrival: ${lastArrival ? lastArrival.toISOString() : age}.`,
        `Checked at: ${now.toISOString()}.`,
        "Friday and Saturday checks are intentionally skipped.",
        "Open HealthSync and run Keep Screen On & Sync if this is unexpected.",
      ].join("\n"),
    }));
  } catch (error) {
    await s3.send(new DeleteObjectCommand({ Bucket: options.bucket, Key: alertKey }));
    throw error;
  }
  return "alerted";
}

export async function handler(): Promise<string> {
  return checkAppleSyncFreshness({
    bucket: required("TABLES_BUCKET"),
    topicArn: required("ALERT_TOPIC_ARN"),
  });
}
