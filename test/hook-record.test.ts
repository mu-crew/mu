import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import {
  readErrorAck,
  readTurnRecord,
  recordStop,
  recordText,
  sentSinceSpawn,
  writeErrorAck,
} from "../src/hook-record.js";

// Minimal native payloads: the sibling murmur release fixtures are unavailable.
const fixtures = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures/hook-record/stops.json"), "utf8"),
) as Record<string, Record<string, unknown>>;
let db: Db;
let dir: string;
const key = { paneId: "%7", identity: "server-a" };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-hook-record-"));
  db = openDb({ path: join(dir, "mu.db") });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("hook turn recorder", () => {
  it.each(["claude", "codex", "muse"])(
    "records %s Stop text and preserves it on a textless Stop",
    (harness) => {
      recordStop(db, key, fixtures[harness]);
      recordStop(db, key, { session_id: "s" });
      expect(readTurnRecord(db, key)).toMatchObject({
        sessionId: "s",
        turns: 2,
        lastText: "answer",
        lastTextTurn: 1,
      });
      recordStop(db, key, { session_id: "new" });
      expect(readTurnRecord(db, key)).toMatchObject({
        sessionId: "new",
        turns: 1,
        lastText: null,
        lastTextTurn: null,
      });
    },
  );
  it("fences server identities strictly: null never matches or overwrites a verified server row", () => {
    recordStop(db, key, { session_id: "s" });
    expect(readTurnRecord(db, { ...key, identity: "server-b" })).toBeUndefined();
    expect(readTurnRecord(db, { ...key, identity: null })).toBeUndefined();
    recordStop(db, { ...key, identity: null }, { session_id: "other" });
    expect(readTurnRecord(db, key)).toMatchObject({ sessionId: "s", turns: 1 });
    expect(readTurnRecord(db, { ...key, identity: null })).toMatchObject({
      sessionId: "other",
      turns: 1,
    });
  });
  it.each(["text-first", "stop-first"])("pairs cursor text %s by generation id", (order) => {
    const payload = fixtures.cursorText;
    if (order === "text-first") recordText(db, key, payload);
    recordStop(db, key, fixtures.cursorStop);
    if (order === "stop-first") recordText(db, key, payload);
    expect(readTurnRecord(db, key)).toMatchObject({
      turns: 1,
      lastText: "cursor answer",
      lastTextTurn: 1,
      generationId: "g",
      pendingText: null,
    });
    recordText(db, key, { ...payload, generation_id: "next", text: "next answer" });
    expect(readTurnRecord(db, key)).toMatchObject({
      turns: 1,
      lastText: "cursor answer",
      lastTextTurn: 1,
      pendingText: "next answer",
    });
    recordStop(db, key, { session_id: "s", generation_id: "next" });
    expect(readTurnRecord(db, key)).toMatchObject({
      turns: 2,
      lastText: "next answer",
      lastTextTurn: 2,
      pendingText: null,
    });
  });
  it("a late or generation-less recordText from another session never resets an active session", () => {
    recordStop(db, key, { session_id: "active", last_assistant_message: "active answer" });
    recordText(db, key, { session_id: "stale", text: "no gen" });
    recordText(db, key, { session_id: "stale", generation_id: "g", text: "stale answer" });
    expect(readTurnRecord(db, key)).toMatchObject({
      sessionId: "active",
      turns: 1,
      lastText: "active answer",
    });
    // Yet a genuine /new-chat text-before-Stop on the same pane preserves the new session's answer.
    recordText(db, key, { session_id: "new-chat", generation_id: "g2", text: "new chat answer" });
    expect(readTurnRecord(db, key)).toMatchObject({
      sessionId: "active",
      turns: 1,
      lastText: "active answer",
    });
    recordStop(db, key, { session_id: "new-chat", generation_id: "g2" });
    expect(readTurnRecord(db, key)).toMatchObject({
      sessionId: "new-chat",
      turns: 1,
      lastText: "new chat answer",
      lastTextTurn: 1,
    });
    // A delayed cross-session response must not overwrite an already-staged answer for the active session.
    recordText(db, key, { session_id: "new-chat", generation_id: "g3", text: "b next answer" });
    recordText(db, key, { session_id: "active", generation_id: "g-old", text: "a delayed" });
    recordStop(db, key, { session_id: "new-chat", generation_id: "g3" });
    expect(readTurnRecord(db, key)).toMatchObject({
      sessionId: "new-chat",
      turns: 2,
      lastText: "b next answer",
      lastTextTurn: 2,
    });
    // A brand-new pane with no settled turns can still stage text before its first Stop.
    const fresh = { paneId: "%99", identity: "server-a" };
    recordText(db, fresh, { session_id: "new", generation_id: "g", text: "first answer" });
    expect(readTurnRecord(db, fresh)).toMatchObject({
      sessionId: "new",
      turns: 0,
      lastText: null,
      pendingText: "first answer",
    });
    recordStop(db, fresh, { session_id: "new", generation_id: "different" });
    expect(readTurnRecord(db, fresh)).toMatchObject({ turns: 1, lastText: null });
  });
  it("two servers can both record their own %3 pane", () => {
    const a = { paneId: "%3", identity: "a" };
    const b = { paneId: "%3", identity: "b" };
    recordStop(db, a, { session_id: "s-a", last_assistant_message: "answer a" });
    recordStop(db, b, { session_id: "s-b", last_assistant_message: "answer b" });
    recordStop(db, a, { session_id: "s-a" });
    expect(readTurnRecord(db, a)).toMatchObject({
      sessionId: "s-a",
      turns: 2,
      lastText: "answer a",
    });
    expect(readTurnRecord(db, b)).toMatchObject({
      sessionId: "s-b",
      turns: 1,
      lastText: "answer b",
    });
  });

  it("a null identity keeps its own isolated row without clobbering a verified server row", () => {
    recordStop(db, key, { session_id: "s" });
    recordStop(db, { ...key, identity: null }, { session_id: "new" });
    expect(readTurnRecord(db, key)).toMatchObject({ sessionId: "s", turns: 1 });
    expect(readTurnRecord(db, { ...key, identity: null })).toMatchObject({
      sessionId: "new",
      turns: 1,
    });
  });

  it("late cursor text from a blocked Stop does not belong to the last settled turn", () => {
    recordStop(db, key, { session_id: "s" });
    recordStop(db, key, fixtures.cursorStop, { settled: false });
    recordText(db, key, fixtures.cursorText);
    expect(readTurnRecord(db, key)).toMatchObject({
      turns: 1,
      lastText: "cursor answer",
      lastTextTurn: null,
    });
  });

  it("writes fail silently on an unavailable table", () => {
    db.exec("DROP TABLE hook_turns");
    expect(() => recordStop(db, key, { session_id: "s" })).not.toThrow();
    expect(() =>
      recordText(db, key, { session_id: "s", generation_id: "g", text: "answer" }),
    ).not.toThrow();
  });
  it("ignores missing session ids and malformed payloads", () => {
    for (const payload of [null, [], "bad", {}, { session_id: "" }]) {
      recordStop(db, key, payload);
      recordText(db, key, payload);
    }
    expect(readTurnRecord(db, key)).toBeUndefined();
  });
});

describe("error acknowledgement (hook_acks)", () => {
  it("none until written; the last write wins; a later error time is not covered by it", () => {
    expect(readErrorAck(db, key)).toBeUndefined();
    expect(writeErrorAck(db, key, 1_700_000_000_000)).toBe(true);
    expect(readErrorAck(db, key)).toBe(1_700_000_000_000);
    expect(writeErrorAck(db, key, 1_700_000_005_000)).toBe(true);
    expect(readErrorAck(db, key)).toBe(1_700_000_005_000);
  });

  it("is per pane and per mux identity; an unfenced read sees the pane's mark", () => {
    writeErrorAck(db, key, 10);
    expect(readErrorAck(db, { paneId: "%8", identity: "server-a" })).toBeUndefined();
    expect(readErrorAck(db, { paneId: "%7", identity: "server-b" })).toBeUndefined();
    expect(readErrorAck(db, { paneId: "%7", identity: null })).toBe(10);
    writeErrorAck(db, { paneId: "%9", identity: null }, 20);
    expect(readErrorAck(db, { paneId: "%9", identity: "server-a" })).toBe(20);
    // One row per pane and identity, however often it is acknowledged.
    writeErrorAck(db, { paneId: "%9", identity: null }, 30);
    const n = db.prepare("SELECT COUNT(*) AS n FROM hook_acks WHERE pane_id = '%9'").get() as {
      n: number;
    };
    expect(n.n).toBe(1);
  });

  it("a write that cannot be made says false, never throws", () => {
    db.exec("DROP TABLE hook_acks");
    expect(writeErrorAck(db, key, 1)).toBe(false);
  });
});

describe("sentSinceSpawn", () => {
  const agent = { name: "w1", workstreamName: "auth", createdAt: "2026-11-29T10:00:00Z" };
  let seq = 0;
  const insertOp = (payload: string, createdAt = "2026-11-29T10:00:01Z") => {
    seq += 1;
    db.prepare(
      `INSERT INTO ops (hlc, machine_id, group_id, entity, key, op, intent, payload, actor, created_at)
         VALUES (?, 'test', 'g1', 'agent', 'auth', 'put', 'agent.send', ?, 'test', ?)`,
    ).run(`0000000000000-000${seq}-test`, payload, createdAt);
  };

  it("distinguishes any send from a confirmed send and ignores near-miss ack values", () => {
    expect(sentSinceSpawn(db, agent)).toBe(false);
    expect(sentSinceSpawn(db, agent, { confirmed: true })).toBe(false);

    insertOp("agent send w1 (mode=send ack=unknown runs=0, 5 bytes)");
    expect(sentSinceSpawn(db, agent)).toBe(true);
    expect(sentSinceSpawn(db, agent, { confirmed: true })).toBe(false);

    insertOp("agent send w1 (mode=send ack=confirmed_extra runs=0, 5 bytes)");
    expect(sentSinceSpawn(db, agent, { confirmed: true })).toBe(false);

    insertOp("agent send w1 (mode=interrupt ack=confirmed, 5 bytes)");
    expect(sentSinceSpawn(db, agent, { confirmed: true })).toBe(true);
  });
});
