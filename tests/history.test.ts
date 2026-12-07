import { describe, expect, it } from "vitest";
import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, ListObjectVersionsCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  activityKey, buildContext, comparisonPhotoDates, CONTEXT_MAX_CHARS, deleteConversation, isValidId, listConversations, readConversation, RETENTION_DAYS,
  saveTurn, subjectFrom, turnKey, type TurnRecord,
} from "../src/history.js";

const BUCKET = "logs-test";
const CONV = "conv-aaaaaaaa";

/** In-memory stand-in for the S3 client. failPuts makes the next N PutObject calls throw. */
function fakeS3(failPuts = 0) {
  const store = new Map<string, string>();
  const state = { puts: 0, failsLeft: failPuts };
  return {
    store,
    state,
    async send(command: unknown): Promise<any> {
      if (command instanceof PutObjectCommand) {
        state.puts += 1;
        if (state.failsLeft > 0) {
          state.failsLeft -= 1;
          throw Object.assign(new Error("throttled"), { name: "SlowDown" });
        }
        store.set(command.input.Key!, String(command.input.Body));
        return {};
      }
      if (command instanceof GetObjectCommand) {
        const body = store.get(command.input.Key!);
        if (body === undefined) throw new Error("NoSuchKey");
        return { Body: { transformToString: async () => body } };
      }
      if (command instanceof ListObjectsV2Command) {
        const prefix = command.input.Prefix ?? "";
        const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
        return { Contents: keys.map((Key) => ({ Key, LastModified: new Date() })), IsTruncated: false };
      }
      throw new Error("unexpected command");
    },
  };
}

function turn(overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    schema: 1, owner: "owner", conversation_id: CONV, turn_id: "turn-00000001", asked_at: "2026-11-17T10:00:00.000Z",
    subject: "How many labs?", question: "How many labs?", answer: "There are 3.", model: "m", rounds: 1, queries: [], ...overrides,
  };
}

const NO_DELAY = [0, 0, 0];

describe("saveTurn", () => {
  it("writes the turn and the activity marker, and reports one attempt when nothing fails", async () => {
    const s3 = fakeS3();
    const t = turn();
    const result = await saveTurn(s3 as never, BUCKET, t, NO_DELAY);
    expect(result).toEqual({ saved: true, attempts: 1 });
    expect(s3.store.has(turnKey(CONV, t.asked_at, t.turn_id))).toBe(true);
    expect(JSON.parse(s3.store.get(activityKey(CONV))!)).toEqual({ conversation_id: CONV, subject: "How many labs?", last_asked_at: t.asked_at });
  });

  it("retries after transient failures and succeeds on a later attempt", async () => {
    const s3 = fakeS3(2);
    const result = await saveTurn(s3 as never, BUCKET, turn(), NO_DELAY);
    expect(result).toEqual({ saved: true, attempts: 3 });
    expect(s3.store.size).toBe(2);
  });

  it("reports not saved, with the error name, after every attempt fails", async () => {
    const s3 = fakeS3(100);
    const result = await saveTurn(s3 as never, BUCKET, turn(), NO_DELAY);
    expect(result).toEqual({ saved: false, attempts: 4, error: "SlowDown" });
    expect(s3.store.size).toBe(0);
  });
});

describe("listConversations", () => {
  const now = new Date("2026-11-17T12:00:00.000Z");
  it("lists chats touched within the retention window, newest first, and leaves out older ones", async () => {
    const s3 = fakeS3();
    const recent = new Date(now.getTime() - 10 * 24 * 3600 * 1000).toISOString();
    const older = new Date(now.getTime() - (RETENTION_DAYS + 5) * 24 * 3600 * 1000).toISOString();
    const newest = new Date(now.getTime() - 1 * 24 * 3600 * 1000).toISOString();
    s3.store.set(activityKey("conv-old-aaaa"), JSON.stringify({ conversation_id: "conv-old-aaaa", subject: "old", last_asked_at: older }));
    s3.store.set(activityKey("conv-rec-aaaa"), JSON.stringify({ conversation_id: "conv-rec-aaaa", subject: "recent", last_asked_at: recent }));
    s3.store.set(activityKey("conv-new-aaaa"), JSON.stringify({ conversation_id: "conv-new-aaaa", subject: "newest", last_asked_at: newest }));
    const list = await listConversations(s3 as never, BUCKET, now);
    expect(list.map((c) => c.subject)).toEqual(["newest", "recent"]);
  });

  it("keeps a chat whose first question is old but which was touched recently", async () => {
    const s3 = fakeS3();
    const touched = new Date(now.getTime() - 2 * 24 * 3600 * 1000).toISOString();
    s3.store.set(activityKey(CONV), JSON.stringify({ conversation_id: CONV, subject: "started long ago", last_asked_at: touched }));
    expect((await listConversations(s3 as never, BUCKET, now)).length).toBe(1);
  });
});

describe("readConversation", () => {
  it("returns every turn of a chat, oldest first, across all dates", async () => {
    const s3 = fakeS3();
    await saveTurn(s3 as never, BUCKET, turn({ turn_id: "turn-00000002", asked_at: "2026-11-17T11:00:00.000Z", question: "second" }), NO_DELAY);
    await saveTurn(s3 as never, BUCKET, turn({ turn_id: "turn-00000001", asked_at: "2026-01-02T09:00:00.000Z", question: "first" }), NO_DELAY);
    const turns = await readConversation(s3 as never, BUCKET, CONV);
    expect(turns.map((t) => t.question)).toEqual(["first", "second"]);
  });
});

describe("deleteConversation", () => {
  it("permanently deletes every turn version, delete marker, and activity version across pages", async () => {
    const stored = [
      { Key: `${turnKey(CONV, "2026-11-17T10:00:00.000Z", "turn-00000001")}`, VersionId: "turn-v1" },
      { Key: `${turnKey(CONV, "2026-11-17T10:00:00.000Z", "turn-00000001")}`, VersionId: "turn-v2" },
      { Key: activityKey(CONV), VersionId: "activity-v1" },
      { Key: activityKey(CONV), VersionId: "activity-delete", IsDeleteMarker: true },
      { Key: "chats/conv-other-aaaa/2026-11-17T10-00-00.000Z_turn-00000001.json", VersionId: "other-v1" },
    ];
    let calls = 0;
    const s3 = {
      async send(command: unknown): Promise<any> {
        if (command instanceof ListObjectVersionsCommand) {
          calls += 1;
          const prefix = command.input.Prefix ?? "";
          const matching = stored
            .filter((item) => item.Key.startsWith(prefix))
            .sort((a, b) => a.Key.localeCompare(b.Key) || a.VersionId.localeCompare(b.VersionId));
          const marker = command.input.KeyMarker ?? "";
          const markerVersion = command.input.VersionIdMarker ?? "";
          const start = marker ? matching.findIndex((item) => item.Key === marker && item.VersionId === markerVersion) + 1 : 0;
          const page = matching.slice(start, start + 1);
          const isTruncated = start + page.length < matching.length;
          return {
            Versions: page.filter((item) => !item.IsDeleteMarker),
            DeleteMarkers: page.filter((item) => item.IsDeleteMarker),
            IsTruncated: isTruncated,
            ...(isTruncated ? { NextKeyMarker: page.at(-1)!.Key, NextVersionIdMarker: page.at(-1)!.VersionId } : {}),
          };
        }
        if (command instanceof DeleteObjectsCommand) {
          for (const object of command.input.Delete?.Objects ?? []) {
            const index = stored.findIndex((item) => item.Key === object.Key && item.VersionId === object.VersionId);
            if (index < 0) throw new Error("version disappeared unexpectedly");
            stored.splice(index, 1);
          }
          return {};
        }
        throw new Error("unexpected command");
      },
    };

    await deleteConversation(s3 as never, BUCKET, CONV);
    expect(stored.map((item) => item.Key)).toEqual(["chats/conv-other-aaaa/2026-11-17T10-00-00.000Z_turn-00000001.json"]);
    expect(calls).toBeGreaterThan(2);
    await expect(deleteConversation(s3 as never, BUCKET, CONV)).resolves.toBeUndefined();
  });

  it("fails explicitly when S3 reports a per-object deletion error", async () => {
    const s3 = {
      async send(command: unknown): Promise<any> {
        if (command instanceof ListObjectVersionsCommand) {
          return { Versions: [{ Key: turnKey(CONV, "2026-11-17T10:00:00.000Z", "turn-00000001"), VersionId: "v1" }], IsTruncated: false };
        }
        if (command instanceof DeleteObjectsCommand) return { Errors: [{ Key: "x", Code: "AccessDenied" }] };
        throw new Error("unexpected command");
      },
    };
    await expect(deleteConversation(s3 as never, BUCKET, CONV)).rejects.toThrow("could not delete");
  });
});

describe("buildContext", () => {
  it("is empty for a new chat", () => {
    expect(buildContext([])).toBe("");
  });

  it("keeps the last six answers as excerpts and labels them as possibly out of date", () => {
    const turns = Array.from({ length: 8 }, (_, i) => turn({ turn_id: `turn-0000000${i}`, question: `q${i}`, answer: `a${i}` }));
    const text = buildContext(turns);
    expect(text).toContain("Question: q7");
    expect(text).toContain("Question: q2");
    expect(text).not.toContain("Question: q1\n");
    expect(text).toContain("Earlier questions: q0; q1");
    expect(text).toContain("may be out of date");
  });

  it("never exceeds the size cap, even with very long answers", () => {
    const long = "x".repeat(50000);
    const turns = Array.from({ length: 20 }, (_, i) => turn({ turn_id: `turn-0000000${i % 10}`, question: `q${i} ${"y".repeat(500)}`, answer: long }));
    expect(buildContext(turns).length).toBeLessThanOrEqual(CONTEXT_MAX_CHARS);
  });

  it("includes the ids of images used in an earlier answer", () => {
    expect(buildContext([turn({ photo_ids: ["aaaaaaaa", "bbbbbbbb"] })])).toContain("Photo ids: aaaaaaaa, bbbbbbbb");
  });

  it("recovers dates only from complete, dated headings in an older comparison", () => {
    const comparison = turn({
      question: "Compare 2 photos",
      answer: "### Photo 1 (2025-01-01)\nDescription\n### Photo 2 (2026-01-01)\nDescription",
    });
    expect(comparisonPhotoDates(comparison)).toEqual(["2025-01-01", "2026-01-01"]);
    expect(comparisonPhotoDates({ ...comparison, question: "What happened?" })).toEqual([]);
    expect(comparisonPhotoDates({ ...comparison, answer: "Photo 1 might be from 2025-01-01" })).toEqual([]);
    expect(comparisonPhotoDates({ ...comparison, question: "Compare 3 photos" })).toEqual([]);
  });
});

describe("helpers", () => {
  it("shortens a long first question to a subject of at most 80 characters", () => {
    expect(subjectFrom("short question")).toBe("short question");
    expect(subjectFrom("a".repeat(200)).length).toBe(80);
  });
  it("accepts only plain ids", () => {
    expect(isValidId("abcdef12-3456")).toBe(true);
    expect(isValidId("../../etc/passwd")).toBe(false);
    expect(isValidId("short")).toBe(false);
  });
});
