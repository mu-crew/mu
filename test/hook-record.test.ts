import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { readTurnRecord, recordStop, recordText } from "../src/hook-record.js";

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
  it("fences server identities, with null matching either side", () => {
    recordStop(db, key, { session_id: "s" });
    expect(readTurnRecord(db, { ...key, identity: "server-b" })).toBeUndefined();
    expect(readTurnRecord(db, { ...key, identity: null })?.turns).toBe(1);
    recordStop(db, { ...key, identity: null }, { session_id: "s" });
    expect(readTurnRecord(db, key)?.turns).toBe(2);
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
  it("a new text-only session starts at zero and never borrows the previous answer", () => {
    recordStop(db, key, { session_id: "old", last_assistant_message: "old answer" });
    recordText(db, key, { session_id: "new", generation_id: "g", text: "new answer" });
    expect(readTurnRecord(db, key)).toMatchObject({
      sessionId: "new",
      turns: 0,
      lastText: null,
      pendingText: "new answer",
    });
    recordStop(db, key, { session_id: "new", generation_id: "different" });
    expect(readTurnRecord(db, key)).toMatchObject({ turns: 1, lastText: null });
  });
  it("a recycled pane on a different server starts a fresh record", () => {
    recordStop(db, key, { session_id: "s", last_assistant_message: "old" });
    recordStop(db, { ...key, identity: "b" }, { session_id: "s" });
    expect(readTurnRecord(db, { ...key, identity: "b" })).toMatchObject({
      turns: 1,
      lastText: null,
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
