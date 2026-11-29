// Typed decision sets (sync v3, slice 4, unit M3; src/decisions.ts): the
// canonical body and content id, the roster-scoped DAG and its head CAS,
// R2-1 unanchored-parent reconciliation, hlcById, and `mu db forget`.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalJson } from "../src/action-context.js";
import { insertAgent } from "../src/agents.js";
import { forget, planForget } from "../src/compact.js";
import { type Db, openDb } from "../src/db.js";
import {
  canonicalCandidateRef,
  canonicalDecisionBody,
  DecisionHeadsConflictError,
  DecisionImportConflictError,
  type DecisionInput,
  forgetTypedRecords,
  importLegacyDecisionChain,
  listDecisionSets,
  parseScopeKey,
  readDecisionSet,
  readGoalNoteSnapshot,
  readNoteOpRefs,
  readRecordCapabilities,
  recordDecisionSet,
  TypedRecordInputError,
  typedRecordId,
} from "../src/decisions.js";
import { formatHlc } from "../src/hlc.js";
import * as sdk from "../src/index.js";
import { withCaptureSuppressed } from "../src/op-context.js";
import { addNote, addTask, deleteTask } from "../src/tasks/edit.js";
import { TaskNoteRangeError, TaskNotFoundError } from "../src/tasks/errors.js";
import { isValidTaskId } from "../src/tasks/id.js";
import { isValidWorkstreamName } from "../src/workstream.js";
import { withEnv } from "./_env.js";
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

// ─── s4fix_records: review findings (sync #1–#5, core #6–#7) ──────────

const notePuts = (task = GOAL): string[] =>
  (
    db
      .prepare(
        "SELECT hlc FROM ops WHERE entity = 'note' AND op = 'put' AND key LIKE ? ORDER BY hlc",
      )
      .all(`${task}#%`) as { hlc: string }[]
  ).map((r) => r.hlc);

/** A peer's copy of an existing op at another HLC (raw, capture suppressed). */
function peerCopyOp(hlc: string, wallMs: number): string {
  const row = db.prepare("SELECT * FROM ops WHERE hlc = ?").get(hlc) as Record<string, unknown>;
  const at = formatHlc({ wallMs, counter: peerCounter++, machineId: "peer-machine" });
  withCaptureSuppressed(db, () =>
    db
      .prepare(
        `INSERT INTO ops (hlc, machine_id, group_id, actor, intent, entity, key, op, payload, created_at, action_context)
         VALUES (?, 'peer-machine', 'g-peer', ?, ?, ?, ?, ?, ?, ?, 'null')`,
      )
      .run(
        at,
        row.actor,
        row.intent,
        row.entity,
        String(row.key).replace(/#[^#]*$/, "#peer1"),
        row.op,
        row.payload,
        row.created_at,
      ),
  );
  return at;
}

describe("normal writes leave legacyNote null (sync #1)", () => {
  it("refuses a non-null legacyNote outside the importer, writing nothing", () => {
    addNote(db, "goal", "JOIN [v1] ...", { workstream: "demo", author: "mural" });
    const [hlc] = notePuts();
    expect(() => record({ legacyNote: hlc ?? null })).toThrow(TypedRecordInputError);
    expect(() => record({ legacyNote: hlc ?? null })).toThrow(/legacyNote/);
    expect(opCount()).toBe(0);
  });
});

describe("readNoteOpRefs (sync #2)", () => {
  it("returns the live note's put HLC by its ordinal", () => {
    addNote(db, "goal", "first", { workstream: "demo", author: "a" });
    addNote(db, "goal", "second", { workstream: "demo", author: "a" });
    const [one, two] = notePuts();
    expect(readNoteOpRefs(db, GOAL, 1)).toEqual([one]);
    expect(readNoteOpRefs(db, GOAL, 2)).toEqual([two]);
  });

  it("returns EVERY surviving put of the note's fold identity, not a winner", () => {
    addNote(db, "goal", "dup", { workstream: "demo", author: "a" });
    const [mine] = notePuts();
    const peer = peerCopyOp(mine ?? "", 9_000_000_000_000);
    expect(readNoteOpRefs(db, GOAL, 1)).toEqual([mine, peer].sort());
  });

  it("drops puts a later del killed, and puts below the task horizon", () => {
    addNote(db, "goal", "old", { workstream: "demo", author: "a" });
    const [old] = notePuts();
    // A peer re-put of the same identity, then the local row's del kills both.
    peerCopyOp(old ?? "", 1);
    db.prepare("DELETE FROM task_notes").run();
    addNote(db, "goal", "new", { workstream: "demo", author: "a" });
    const fresh = notePuts().at(-1);
    expect(readNoteOpRefs(db, GOAL, 1)).toEqual([fresh]);
    deleteTask(db, "goal", "demo", { dryRun: false });
    addTask(db, { workstream: "demo", localId: "goal", title: "again" });
    expect(() => readNoteOpRefs(db, GOAL, 1)).toThrow(TaskNoteRangeError);
  });

  it("a note number out of range or a dead task is exit 3", () => {
    expect(() => readNoteOpRefs(db, GOAL, 1)).toThrow(TaskNoteRangeError);
    expect(() => readNoteOpRefs(db, "demo/ghost", 1)).toThrow(TaskNotFoundError);
  });

  it("is exported from the SDK", () => {
    expect(sdk.readNoteOpRefs).toBe(readNoteOpRefs);
    expect(sdk.readGoalNoteSnapshot).toBe(readGoalNoteSnapshot);
    expect(sdk.importLegacyDecisionChain).toBe(importLegacyDecisionChain);
  });
});

describe("readGoalNoteSnapshot (sync #1)", () => {
  it("is stable across reads, changes with the goal's notes, and ignores other tasks", () => {
    const empty = readGoalNoteSnapshot(db, GOAL);
    expect(empty).toMatch(/^[0-9a-f]{64}$/);
    expect(readGoalNoteSnapshot(db, GOAL)).toBe(empty);
    addTask(db, { workstream: "demo", localId: "other", title: "o" });
    addNote(db, "other", "elsewhere", { workstream: "demo" });
    expect(readGoalNoteSnapshot(db, GOAL)).toBe(empty);
    addNote(db, "goal", "JOIN [v1]", { workstream: "demo", author: "mural" });
    const one = readGoalNoteSnapshot(db, GOAL);
    expect(one).not.toBe(empty);
    db.prepare("DELETE FROM task_notes").run();
    expect(readGoalNoteSnapshot(db, GOAL)).not.toBe(one);
  });

  it("writes nothing and refuses a dead goal", () => {
    const before = (db.prepare("SELECT COUNT(*) AS n FROM ops").get() as { n: number }).n;
    readGoalNoteSnapshot(db, GOAL);
    expect((db.prepare("SELECT COUNT(*) AS n FROM ops").get() as { n: number }).n).toBe(before);
    expect(() => readGoalNoteSnapshot(db, "demo/ghost")).toThrow(TaskNotFoundError);
  });
});

describe("importLegacyDecisionChain (sync #1, core #6)", () => {
  const rev = (legacyNote: string | null, rationale: string) => {
    const { setId: _s, parents: _p, ...rest } = input({ rationale, legacyNote });
    return rest;
  };
  let n1: string;
  let n2: string;
  beforeEach(() => {
    addNote(db, "goal", "JOIN [v1] one", { workstream: "demo", author: "mural" });
    addNote(db, "goal", "JOIN [v1] two", { workstream: "demo", author: "mural" });
    [n1, n2] = notePuts() as [string, string];
  });
  const run = (over: Partial<Parameters<typeof importLegacyDecisionChain>[1]> = {}) =>
    importLegacyDecisionChain(db, {
      goal: GOAL,
      setId: "s1",
      revisions: [rev(n1, "first"), rev(n2, "second")],
      expectedNoteSnapshot: readGoalNoteSnapshot(db, GOAL),
      author: "mural",
      ...over,
    });

  it("imports the whole chain oldest first, linked root -> successor, in one group", () => {
    const r = run();
    expect(r.replayed).toBe(false);
    const [first, second] = r.records;
    expect(first?.parents).toEqual([]);
    expect(second?.parents).toEqual([first?.id]);
    expect(r.records.map((x) => x.legacyNote)).toEqual([n1, n2]);
    const ops = db
      .prepare("SELECT hlc, group_id, intent FROM ops WHERE entity = 'decision' ORDER BY hlc")
      .all() as { hlc: string; group_id: string; intent: string }[];
    expect(ops.map((o) => o.hlc)).toEqual(r.hlcs);
    expect(new Set(ops.map((o) => o.group_id)).size).toBe(1);
    expect(readDecisionSet(db, GOAL, "s1")).toMatchObject({
      state: "decided",
      heads: [second?.id],
    });
  });

  it("an exact completed import replays; nothing new is written", () => {
    const first = run();
    const again = run();
    expect(again).toMatchObject({ replayed: true, hlcs: first.hlcs });
    expect(again.records).toEqual(first.records);
    expect(opCount()).toBe(2);
  });

  it("a stale note snapshot is refused (exit 4), writing nothing", () => {
    const token = readGoalNoteSnapshot(db, GOAL);
    addNote(db, "goal", "late JOIN", { workstream: "demo", author: "mural" });
    let err: unknown;
    try {
      run({ expectedNoteSnapshot: token });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DecisionImportConflictError);
    expect((err as DecisionImportConflictError).exitCode).toBe(4);
    expect(opCount()).toBe(0);
  });

  it("competing typed history or a partial prefix is reported, never filled around", () => {
    const native = record({ rationale: "native" });
    expect(() => run()).toThrow(DecisionImportConflictError);
    expect(opCount()).toBe(1);
    // A partial prefix: only the root was imported before.
    db.close();
    db = openDb({ path: join(dir, "p.db") });
    addTask(db, { workstream: "demo", localId: "goal", title: "goal" });
    addNote(db, "goal", "JOIN [v1] one", { workstream: "demo", author: "mural" });
    addNote(db, "goal", "JOIN [v1] two", { workstream: "demo", author: "mural" });
    [n1, n2] = notePuts() as [string, string];
    run({ revisions: [rev(n1, "first")] });
    expect(() => run()).toThrow(DecisionImportConflictError);
    expect(opCount()).toBe(1);
    expect(native.replayed).toBe(false);
  });

  it("a mid-chain failure publishes no typed prefix", () => {
    expect(() => run({ revisions: [rev(n1, "first"), rev(n2, "   ")] })).toThrow(
      TypedRecordInputError,
    );
    expect(opCount()).toBe(0);
    expect(readDecisionSet(db, GOAL, "s1").state).toBe("none");
  });

  it("every revision names a distinct surviving note put of the goal", () => {
    expect(() => run({ revisions: [rev(null, "first")] })).toThrow(/legacyNote/);
    expect(() => run({ revisions: [rev(n1, "a"), rev(n1, "b")] })).toThrow(/legacyNote/);
    const foreign = formatHlc({ wallMs: 1, counter: 0, machineId: "nowhere" });
    expect(() => run({ revisions: [rev(foreign, "a")] })).toThrow(/legacyNote/);
    expect(() => run({ revisions: [] })).toThrow(TypedRecordInputError);
    expect(opCount()).toBe(0);
  });

  it("refuses a roster change inside the chain and parents that are not the chain's", () => {
    const other = {
      ...rev(n2, "second"),
      candidates: [A],
      dispositions: [{ ref: A, verdict: "keep" as const, reason: "" }],
    };
    expect(() => run({ revisions: [rev(n1, "first"), other] })).toThrow(/roster/);
    expect(() =>
      run({ revisions: [{ ...rev(n1, "first"), parents: ["a".repeat(64)] }] as never }),
    ).toThrow(/parents/);
    expect(opCount()).toBe(0);
  });
});

describe("strict ref grammar (sync #3)", () => {
  it("task refs and scopes follow mu's workstream and task-id rules", () => {
    for (const bad of [
      "task:demo/a/b",
      "task:demo/a#1",
      "task:DEMO/x",
      "task:demo/Bad",
      "task:mu-x/y",
      `task:demo/${"a".repeat(65)}`,
    ])
      expect(() => canonicalCandidateRef(bad), bad).toThrow(TypedRecordInputError);
    expect(canonicalCandidateRef("task:demo/arm_b-2")).toBe("task:demo/arm_b-2");
    expect(() => parseScopeKey("goal", "demo/a b")).toThrow(TypedRecordInputError);
    expect(() => parseScopeKey("goal", "Demo/a")).toThrow(TypedRecordInputError);
  });

  it("agrees with isValidWorkstreamName and isValidTaskId (its restated rules)", () => {
    const names = [
      "a",
      "demo",
      "demo-2",
      "d_x",
      "mu-x",
      "mu",
      "Demo",
      "1a",
      "a.b",
      "-a",
      "a".repeat(32),
      "a".repeat(33),
      "a".repeat(64),
      "a".repeat(65),
      "",
    ];
    for (const ws of names)
      for (const id of names) {
        const ok = isValidWorkstreamName(ws) && isValidTaskId(id);
        const parsed = (() => {
          try {
            parseScopeKey("goal", `${ws}/${id}`);
            return true;
          } catch {
            return false;
          }
        })();
        expect(parsed, `${ws}/${id}`).toBe(ok);
      }
  });
});

describe("unfiltered multi-lane reads (sync #5)", () => {
  it("a lane holding only invalid revisions does not turn a single head into a conflict", () => {
    const mine = record();
    peerPut({
      candidates: [A, "task:demo/arm-c"],
      dispositions: [
        { ref: A, verdict: "keep", reason: "" },
        { ref: "task:demo/arm-c", verdict: "drop", reason: "" },
      ],
      parents: [mine.record.id],
      rationale: "cross-lane link",
    });
    expect(readDecisionSet(db, GOAL, "s1")).toMatchObject({
      state: "decided",
      heads: [mine.record.id],
    });
  });
});

describe("capabilities upper bound (sync #4, core #7)", () => {
  it("a newer schema or capture stamp than this build reports typedRecords false", () => {
    db.prepare("UPDATE schema_version SET version = 16").run();
    expect(readRecordCapabilities(db)).toMatchObject({ schema: 16, typedRecords: false });
    db.prepare("UPDATE schema_version SET version = 15, capture_version = 11").run();
    expect(readRecordCapabilities(db)).toMatchObject({ capture: 11, typedRecords: false });
  });
});

describe("op context names the goal's workstream (sync #6)", () => {
  it("a managed worker's decision in its own workstream is a worker op", async () => {
    insertAgent(db, { name: "w1", workstream: "demo", paneId: "%1" });
    const env: Record<string, string | undefined> = {
      MU_ACTOR_SESSION: "pi:w1",
      PI_SESSION_ID: undefined,
      MU_MANAGED_AGENT: "1",
      MU_WORKSTREAM: "demo",
      MU_AGENT_NAME: "w1",
      MU_ORCHESTRATOR: undefined,
      MU_DELEGATE: undefined,
    };
    const go = async (keys: string[]): Promise<void> => {
      const [k, ...rest] = keys;
      if (k === undefined) {
        record();
        return;
      }
      await withEnv(k, env[k], () => go(rest));
    };
    await go(Object.keys(env));
    expect(db.prepare("SELECT actor_role FROM ops WHERE entity = 'decision'").get()).toEqual({
      actor_role: "worker",
    });
  });
});
