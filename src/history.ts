import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, ListObjectVersionsCommand, PutObjectCommand } from "@aws-sdk/client-s3";

// Chat history in S3. The app can permanently delete one conversation, including every stored version.
//
//   chats/<conversation_id>/<asked_at>_<turn_id>.json   one object per question and answer (the record)
//   activity/<conversation_id>.json                     latest activity: subject and time, overwritten per turn
//
// The list of chats is built from activity/ and shows chats whose last question is within RETENTION_DAYS.

export const RETENTION_DAYS = 120;
export const SUBJECT_MAX = 80;
/** Server-side attempts: 4 tries, waiting 1, 3, and 8 seconds between them (about 12 seconds of waiting). */
export const SERVER_RETRY_DELAYS_MS = [1000, 3000, 8000];

export interface QueryRecord {
  sql: string;
  ok: boolean;
  row_count: number;
  bytes_scanned: number;
  error?: string;
  columns: string[];
  rows: (string | null)[][];
}

export interface TurnRecord {
  schema: 1;
  owner: string;
  conversation_id: string;
  turn_id: string;
  asked_at: string; // ISO time
  subject: string;
  question: string;
  answer: string;
  model: string;
  rounds: number;
  queries: QueryRecord[];
  /** Ids of the progress photos the answer looked at (the images themselves are not stored in the chat record). */
  photo_ids?: string[];
}

export interface ConversationSummary {
  conversation_id: string;
  subject: string;
  last_asked_at: string;
}

export interface S3Like {
  send(command: PutObjectCommand | GetObjectCommand | ListObjectsV2Command | ListObjectVersionsCommand | DeleteObjectsCommand): Promise<any>;
}

export function turnKey(conversationId: string, askedAt: string, turnId: string): string {
  return `chats/${conversationId}/${askedAt.replace(/:/g, "-")}_${turnId}.json`;
}

export function activityKey(conversationId: string): string {
  return `activity/${conversationId}.json`;
}

export function subjectFrom(question: string): string {
  const oneLine = question.replace(/\s+/g, " ").trim();
  return oneLine.length <= SUBJECT_MAX ? oneLine : `${oneLine.slice(0, SUBJECT_MAX - 1)}…`;
}

export function isValidId(value: string): boolean {
  return /^[A-Za-z0-9-]{8,64}$/.test(value);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Writes one turn and its activity marker. Retries with the given delays.
 * Returns saved=false with the last error when every attempt fails; the caller shows that to the owner.
 */
export async function saveTurn(
  s3: S3Like,
  bucket: string,
  turn: TurnRecord,
  delays: number[] = SERVER_RETRY_DELAYS_MS,
): Promise<{ saved: boolean; attempts: number; error?: string }> {
  const body = JSON.stringify(turn);
  const marker = JSON.stringify({ conversation_id: turn.conversation_id, subject: turn.subject, last_asked_at: turn.asked_at });
  let lastError = "";
  for (let attempt = 1; attempt <= delays.length + 1; attempt += 1) {
    try {
      await s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: turnKey(turn.conversation_id, turn.asked_at, turn.turn_id),
        Body: body,
        ContentType: "application/json",
        ServerSideEncryption: "AES256",
      }));
      await s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: activityKey(turn.conversation_id),
        Body: marker,
        ContentType: "application/json",
        ServerSideEncryption: "AES256",
      }));
      return { saved: true, attempts: attempt };
    } catch (error) {
      lastError = error instanceof Error ? error.name : "unknown error";
      const wait = delays[attempt - 1];
      if (wait === undefined) break;
      await sleep(wait);
    }
  }
  return { saved: false, attempts: delays.length + 1, error: lastError };
}

async function listAll(s3: S3Like, bucket: string, prefix: string): Promise<{ Key: string; LastModified?: Date }[]> {
  const out: { Key: string; LastModified?: Date }[] = [];
  let token: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
    for (const item of page.Contents ?? []) out.push({ Key: item.Key, LastModified: item.LastModified });
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return out;
}

async function readJson<T>(s3: S3Like, bucket: string, key: string): Promise<T> {
  const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return JSON.parse(await response.Body.transformToString("utf8")) as T;
}

/** Chats whose last question is within RETENTION_DAYS of now, newest first. */
export async function listConversations(s3: S3Like, bucket: string, now: Date): Promise<ConversationSummary[]> {
  const cutoff = now.getTime() - RETENTION_DAYS * 24 * 3600 * 1000;
  const keys = (await listAll(s3, bucket, "activity/")).map((o) => o.Key);
  const markers = await Promise.all(keys.map((k) => readJson<ConversationSummary>(s3, bucket, k)));
  return markers
    .filter((m) => Date.parse(m.last_asked_at) >= cutoff)
    .sort((a, b) => (a.last_asked_at < b.last_asked_at ? 1 : -1));
}

/** All saved turns of one chat, oldest first. */
export async function readConversation(s3: S3Like, bucket: string, conversationId: string): Promise<TurnRecord[]> {
  const keys = (await listAll(s3, bucket, `chats/${conversationId}/`)).map((o) => o.Key).sort();
  const turns = await Promise.all(keys.map((k) => readJson<TurnRecord>(s3, bucket, k)));
  return turns.sort((a, b) => (a.asked_at < b.asked_at ? -1 : 1));
}

type StoredVersion = { key: string; versionId: string };

async function listVersions(s3: S3Like, bucket: string, prefix: string, exactKey = false): Promise<StoredVersion[]> {
  const out: StoredVersion[] = [];
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  do {
    const page = await s3.send(new ListObjectVersionsCommand({
      Bucket: bucket,
      Prefix: prefix,
      MaxKeys: 1000,
      KeyMarker: keyMarker,
      VersionIdMarker: versionIdMarker,
    }));
    for (const item of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]) {
      if (!item.Key || !item.VersionId) throw new Error("S3 returned an incomplete object version");
      if (exactKey && item.Key !== prefix) continue;
      out.push({ key: item.Key, versionId: item.VersionId });
    }
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
    if (page.IsTruncated && (!keyMarker || !versionIdMarker)) throw new Error("S3 returned incomplete version pagination markers");
  } while (keyMarker);
  return out;
}

async function deleteVersions(s3: S3Like, bucket: string, versions: StoredVersion[]): Promise<void> {
  for (let offset = 0; offset < versions.length; offset += 1000) {
    const batch = versions.slice(offset, offset + 1000);
    const response = await s3.send(new DeleteObjectsCommand({
      Bucket: bucket,
      Delete: {
        Objects: batch.map(({ key, versionId }) => ({ Key: key, VersionId: versionId })),
        Quiet: true,
      },
    }));
    if (response.Errors?.length) throw new Error(`S3 could not delete ${response.Errors.length} history version(s)`);
  }
}

/**
 * Permanently deletes every stored version of a conversation and its list marker.
 * A second pass catches objects written while the first pass was listed.
 */
export async function deleteConversation(s3: S3Like, bucket: string, conversationId: string): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    const turns = await listVersions(s3, bucket, `chats/${conversationId}/`);
    await deleteVersions(s3, bucket, turns);
    const marker = await listVersions(s3, bucket, activityKey(conversationId), true);
    await deleteVersions(s3, bucket, marker);
  }
  const remainingTurns = await listVersions(s3, bucket, `chats/${conversationId}/`);
  const remainingMarker = await listVersions(s3, bucket, activityKey(conversationId), true);
  if (remainingTurns.length || remainingMarker.length) throw new Error("Chat history changed while it was being deleted");
}

// ---- Context for the next question ----------------------------------------------------------------

export const CONTEXT_RECENT_TURNS = 6;
export const CONTEXT_MAX_CHARS = 6000;
const ANSWER_EXCERPT = 800;
const EARLIER_LIST_MAX = 1000;

/** Older comparisons saved dated photo headings but not photo ids. Only recover that exact format. */
export function comparisonPhotoDates(turn: TurnRecord): string[] {
  const count = /^Compare (\d+) photos(?:$|:)/.exec(turn.question);
  if (!count) return [];
  const dates = [...turn.answer.matchAll(/^#{1,6}\s+Photo \d+ \((\d{4}-\d{2}-\d{2})\)\s*$/gm)].map((match) => match[1]!);
  return dates.length === Number(count[1]) ? dates : [];
}

/**
 * Builds the context sent with a new question. The last few turns keep an excerpt of their answers. Older turns
 * are reduced to their questions. Previous answers are labelled as possibly stale, so the model re-runs SQL for facts.
 * The result never exceeds CONTEXT_MAX_CHARS.
 */
export function buildContext(turns: TurnRecord[]): string {
  if (turns.length === 0) return "";
  const recent = turns.slice(-CONTEXT_RECENT_TURNS);
  const older = turns.slice(0, Math.max(0, turns.length - CONTEXT_RECENT_TURNS));
  const parts: string[] = ["Earlier in this conversation. Previous answers may be out of date: re-run SQL for any current figure."];
  if (older.length) {
    let list = older.map((t) => t.question.replace(/\s+/g, " ").trim()).join("; ");
    if (list.length > EARLIER_LIST_MAX) list = `${list.slice(0, EARLIER_LIST_MAX - 1)}…`;
    parts.push(`Earlier questions: ${list}`);
  }
  for (const t of recent) {
    const excerpt = t.answer.length > ANSWER_EXCERPT ? `${t.answer.slice(0, ANSWER_EXCERPT - 1)}…` : t.answer;
    parts.push(`Question: ${t.question}${t.photo_ids?.length ? `\nPhoto ids: ${t.photo_ids.join(", ")}` : ""}\nPrevious answer (excerpt): ${excerpt}`);
  }
  let text = parts.join("\n\n");
  if (text.length > CONTEXT_MAX_CHARS) text = `${text.slice(0, CONTEXT_MAX_CHARS - 1)}…`;
  return text;
}
