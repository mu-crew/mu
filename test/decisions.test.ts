// Typed decision sets (sync v3, slice 4, unit M3; src/decisions.ts): the
// canonical body and content id, the roster-scoped DAG and its head CAS,
// R2-1 unanchored-parent reconciliation, hlcById, and `mu db forget`.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalJson } from "../src/action-context.js";
import { forget, planForget } from "../src/compact.js";
import { type Db, openDb } from "../src/db.js";
import {
  canonicalCandidateRef,
  canonicalDecisionBody,
  DecisionHeadsConflictError,
  type DecisionInput,
  forgetTypedRecords,
  listDecisionSets,
  readDecisionSet,
  readRecordCapabilities,
  recordDecisionSet,
  TypedRecordInputError,
  typedRecordId,
} from "../src/decisions.js";
import { formatHlc } from "../src/hlc.js";
import { withCaptureSuppressed } from "../src/op-context.js";
import { addTask, deleteTask } from "../src/tasks/edit.js";
import { TaskNotFoundError } from "../src/tasks/errors.js";
import { rmFixtureDir } from "./_fs.js";
import { legacyHardTeardown } from "./_teardown.js";

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-decisions-"));
  db = openDb({ path: join(dir, "mu.db") });
  addTask(db, { workstream: "demo", localId: "goal", title: "goal" });
});

afterEach(() => {
  try {
    db.close();
  } catch {}
  rmFixtureDir(dir);
});

const GOAL = "demo/goal" as const;
const UUID = "0F8FAD5B-D9CB-469F-A165-70867728950E";
const A = `thread:pi:${UUID}@EntryX`;
const B = "task:demo/arm-b";

const input = (over: Partial<DecisionInput> = {}): DecisionInput => ({
  setId: "s1",
  parents: [],
  candidates: [A, B],
  dispositions: [
    { ref: A, verdict: "keep", reason: "" },
    { ref: B, verdict: "drop", reason: "slower" },
  ],
  evidence: [],
  rationale: "keep the fast arm",
  legacyNote: null,
  ...over,
});

const record = (over: Partial<DecisionInput> = {}, author = "orch") =>
  recordDecisionSet(db, { goal: GOAL, input: input(over), author });

const opCount = (entity = "decision"): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM ops WHERE entity = ?").get(entity) as { n: number }).n;

let peerCounter = 0;
/** A peer's revision, applied the way ingest does (capture suppressed, its HLC). */
function peerPut(over: Partial<DecisionInput>, wallMs = 4_000_000_000_000): string {
  const body = canonicalDecisionBody(input(over), "peer");
  const id = typedRecordId("decision", GOAL, body);
  const hlc = formatHlc({ wallMs, counter: peerCounter++, machineId: "peer-machine" });
  withCaptureSuppressed(db, () =>
    db
      .prepare(
        "INSERT INTO decision_sets (goal_key, decision_id, hlc, body_json) VALUES (?, ?, ?, ?)",
      )
      .run(GOAL, id, hlc, canonicalJson(body)),
  );
  return id;
}

const reasons = (r: string) => input().dispositions.map((d) => ({ ...d, reason: r }));

describe("canonical refs and body", () => {
  it("lowercases only the thread UUID and keeps the entry id's case", () => {
    expect(canonicalCandidateRef(A)).toBe(`thread:pi:${UUID.toLowerCase()}@EntryX`);
    expect(canonicalCandidateRef(`thread:pi:${UUID}`)).toBe(`thread:pi:${UUID.toLowerCase()}`);
    expect(() => canonicalCandidateRef("thread:pi:not-a-uuid")).toThrow(TypedRecordInputError);
    expect(() => canonicalCandidateRef("task:demo/ bad")).toThrow(TypedRecordInputError);
    expect(() => canonicalCandidateRef("session:x")).toThrow(TypedRecordInputError);
  });

  it("refuses duplicates after canonicalization, an incomplete partition, a blank rationale", () => {
    const dupe = `thread:pi:${UUID.toLowerCase()}@EntryX`;
    expect(() => record({ candidates: [A, dupe] })).toThrow(/twice/);
    expect(() => record({ dispositions: [{ ref: A, verdict: "keep", reason: "" }] })).toThrow(
      /no disposition/,
    );
    expect(() => record({ rationale: "   " })).toThrow(/rationale/);
    expect(() =>
      record({ evidence: [{ ref: "task:demo/other", sha256: "a".repeat(64) }] }),
    ).toThrow(/not a candidate/);
    expect(() => record({ candidates: [] })).toThrow(/empty/);
    expect(opCount()).toBe(0);
  });

  it("the id ignores input order and the caller's ref case", () => {
    const one = canonicalDecisionBody(input(), "o");
    const two = canonicalDecisionBody(
      input({
        candidates: [B, A.replace(UUID, UUID.toLowerCase())],
        dispositions: [...input().dispositions].reverse(),
      }),
      "o",
    );
    expect(typedRecordId("decision", GOAL, one)).toBe(typedRecordId("decision", GOAL, two));
  });
});

describe("record and read", () => {
  it("a root decides the set; its put carries the reserved HLC (hlcById)", () => {
    const r = record({ dispositions: reasons("") });
    expect(r.replayed).toBe(false);
    expect(r.record.id).toMatch(/^[0-9a-f]{64}$/);
    const op = db
      .prepare("SELECT hlc, key, intent, actor FROM ops WHERE entity = 'decision'")
      .get() as Record<string, string>;
    expect(op).toEqual({
      hlc: r.hlc,
      key: `${GOAL}#${r.record.id}`,
      intent: "decision.record",
      actor: "orch",
    });
    const read = readDecisionSet(db, GOAL, "s1");
    expect(read).toMatchObject({ state: "decided", heads: [r.record.id], unanchored: [] });
    expect(read.current?.id).toBe(r.record.id);
    expect(read.hlcById).toEqual({ [r.record.id]: r.hlc });
  });

  it("an identical retry is a replay: no new op, same occurrence", () => {
    const first = record();
    const again = record();
    expect(again).toMatchObject({ replayed: true, hlc: first.hlc });
    expect(opCount()).toBe(1);
  });

  it("a successor CASes on the heads; stale parents are refused", () => {
    const root = record();
    expect(() => record({ rationale: "second root" })).toThrow(DecisionHeadsConflictError);
    const next = record({ parents: [root.record.id], rationale: "revised" });
    expect(readDecisionSet(db, GOAL, "s1")).toMatchObject({
      state: "decided",
      heads: [next.record.id],
    });
    expect(() => record({ parents: [root.record.id], rationale: "late" })).toThrow(
      DecisionHeadsConflictError,
    );
  });

  it("an empty set reads none; a missing goal is TaskNotFoundError", () => {
    expect(readDecisionSet(db, GOAL, "s1")).toMatchObject({
      state: "none",
      heads: [],
      current: null,
    });
    expect(() => readDecisionSet(db, "demo/nope", "s1")).toThrow(TaskNotFoundError);
    expect(() => recordDecisionSet(db, { goal: "demo/nope", input: input(), author: "o" })).toThrow(
      TaskNotFoundError,
    );
  });
});

describe("concurrent heads", () => {
  it("two successors of one root are a conflict; a merge naming both decides", () => {
    const root = record();
    const b = peerPut({ parents: [root.record.id], rationale: "peer b" });
    const c = peerPut({ parents: [root.record.id], rationale: "peer c" });
    const read = readDecisionSet(db, GOAL, "s1");
    expect(read.state).toBe("conflict");
    expect(read.current).toBeNull();
    expect(read.heads).toEqual([b, c].sort());
    expect(() => record({ parents: [b], rationale: "half" })).toThrow(DecisionHeadsConflictError);
    const merge = record({ parents: [c, b], rationale: "merged" });
    expect(readDecisionSet(db, GOAL, "s1")).toMatchObject({
      state: "decided",
      heads: [merge.record.id],
    });
  });

  it("two roots are both heads whatever their HLC order", () => {
    const x = peerPut({ rationale: "x" }, 5_000_000_000_000);
    const y = peerPut({ rationale: "y" }, 4_000_000_000_000);
    expect(readDecisionSet(db, GOAL, "s1")).toMatchObject({
      state: "conflict",
      heads: [x, y].sort(),
    });
  });
});

describe("R2-1: unanchored parents are a reconcilable conflict", () => {
  it("a lone tip with a missing parent is conflict (not pending) and can be reconciled", () => {
    const tip = peerPut({ parents: ["f".repeat(64)], rationale: "orphan" });
    const read = readDecisionSet(db, GOAL, "s1");
    expect(read).toMatchObject({
      state: "conflict",
      heads: [tip],
      unanchored: [tip],
      current: null,
    });
    const fix = record({ parents: read.heads, rationale: "reconcile" });
    expect(readDecisionSet(db, GOAL, "s1")).toMatchObject({
      state: "decided",
      heads: [fix.record.id],
      unanchored: [],
    });
  });

  it("an unanchored tip does not hide anchored heads; reconciliation names both", () => {
    const root = record();
    const tip = peerPut({ parents: [root.record.id, "e".repeat(64)], rationale: "waits" });
    const read = readDecisionSet(db, GOAL, "s1");
    expect(read.state).toBe("conflict");
    expect(read.heads).toEqual([root.record.id, tip].sort());
    expect(read.unanchored).toEqual([tip]);
    const fix = record({ parents: [tip, root.record.id], rationale: "reconcile" });
    expect(readDecisionSet(db, GOAL, "s1").current?.id).toBe(fix.record.id);
  });

  it("a parent below the task horizon reads like a missing one", () => {
    const old = record();
    deleteTask(db, "goal", "demo", { dryRun: false });
    addTask(db, { workstream: "demo", localId: "goal", title: "goal again" });
    // The old life's revision is dead; a peer child of it arrives above the horizon.
    const child = peerPut({ parents: [old.record.id], rationale: "child" }, 9_000_000_000_000);
    const read = readDecisionSet(db, GOAL, "s1");
    expect(read.hlcById[old.record.id]).toBeUndefined();
    expect(read).toMatchObject({ state: "conflict", heads: [child], unanchored: [child] });
    // The same content can be recorded again in the new life (a second witness).
    const fresh = record({ parents: [child], rationale: "reconcile" });
    expect(fresh.replayed).toBe(false);
    expect(readDecisionSet(db, GOAL, "s1").current?.id).toBe(fresh.record.id);
  });
});

describe("roster lanes", () => {
  const otherRoster = {
    candidates: [A, "task:demo/arm-c"],
    dispositions: [
      { ref: A, verdict: "keep" as const, reason: "" },
      { ref: "task:demo/arm-c", verdict: "drop" as const, reason: "" },
    ],
  };

  it("a foreign-roster record neither replaces nor blocks the expected roster", () => {
    const mine = record();
    const theirs = peerPut({ ...otherRoster, rationale: "foreign" });
    const scoped = readDecisionSet(db, GOAL, "s1", { expectedCandidates: [B, A] });
    expect(scoped).toMatchObject({ state: "decided", heads: [mine.record.id] });
    expect(scoped.foreign.map((r) => r.id)).toEqual([theirs]);
    // Unfiltered, two lanes are a conflict, never a winner.
    expect(readDecisionSet(db, GOAL, "s1")).toMatchObject({
      state: "conflict",
      current: null,
      heads: [mine.record.id, theirs].sort(),
    });
    // The writer's CAS uses its own roster's lane.
    const next = record({ parents: [mine.record.id], rationale: "revised" });
    expect(next.replayed).toBe(false);
  });

  it("a link into another lane is invalid, reported, and never a head", () => {
    const mine = record();
    const bad = peerPut({ ...otherRoster, parents: [mine.record.id], rationale: "cross" });
    const scoped = readDecisionSet(db, GOAL, "s1", { expectedCandidates: otherRoster.candidates });
    expect(scoped.invalid).toEqual([bad]);
    expect(scoped.heads).toEqual([]);
    expect(scoped.state).toBe("none");
  });

  it("listDecisionSets summarizes every live set", () => {
    record();
    record({ setId: "s2" });
    expect(listDecisionSets(db, GOAL).map((s) => [s.setId, s.state])).toEqual([
      ["s1", "decided"],
      ["s2", "decided"],
    ]);
  });
});

describe("forget and capabilities", () => {
  it("forget drops the scope's typed rows (not a prefix sibling) and writes no op", () => {
    record();
    addTask(db, { workstream: "demo-2", localId: "goal", title: "g" });
    recordDecisionSet(db, { goal: "demo-2/goal", input: input(), author: "o" });
    legacyHardTeardown(db, "demo");
    const ops = (db.prepare("SELECT COUNT(*) AS n FROM ops").get() as { n: number }).n;
    expect(() => db.prepare("DELETE FROM decision_sets").run()).toThrow(/typed history/);
    forget(db, planForget(db, ["demo"]));
    const keys = (
      db.prepare("SELECT goal_key FROM decision_sets").all() as { goal_key: string }[]
    ).map((r) => r.goal_key);
    expect(keys).toEqual(["demo-2/goal"]);
    const after = (db.prepare("SELECT COUNT(*) AS n FROM ops").get() as { n: number }).n;
    expect(after).toBeLessThan(ops); // forget deleted demo's ops and added none
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM ops WHERE key LIKE 'demo/%' OR key = 'demo'").get(),
    ).toEqual({ n: 0 });
    expect(forgetTypedRecords(db, "demo")).toEqual({ decisions: 0, landings: 0 });
  });

  it("reports schema 15 / capture 10 / typed records", () => {
    expect(readRecordCapabilities(db)).toEqual({ schema: 15, capture: 10, typedRecords: true });
  });
});
