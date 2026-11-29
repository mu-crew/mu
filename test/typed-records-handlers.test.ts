// Handler-level tests of `mu decision` / `mu landing` (src/cli/decisions.ts,
// src/cli/landings.ts). Commander wiring is unit M5's; these call the
// handlers with parsed arguments, and pin that the capability probe opens the
// DB read-only and creates nothing.

import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decisionCapabilities,
  decisionList,
  decisionRecord,
  decisionShow,
} from "../src/cli/decisions.js";
import { landingList, landingRecord } from "../src/cli/landings.js";
import { type Db, openDb } from "../src/db.js";
import { TypedRecordInputError } from "../src/decisions.js";
import { readLandingCompletion } from "../src/landings.js";
import { addTask } from "../src/tasks/edit.js";
import { TaskNotFoundError } from "../src/tasks/errors.js";
import { closeTask } from "../src/tasks/lifecycle.js";
import { rmFixtureDir } from "./_fs.js";

let dir: string;
let dbPath: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-typed-handlers-"));
  dbPath = join(dir, "mu.db");
  db = openDb({ path: dbPath });
  addTask(db, { workstream: "demo", localId: "goal", title: "goal" });
});

afterEach(() => {
  try {
    db.close();
  } catch {}
  rmFixtureDir(dir);
});

const INPUT = JSON.stringify({
  setId: "s1",
  parents: [],
  candidates: ["task:demo/a"],
  dispositions: [{ ref: "task:demo/a", verdict: "keep", reason: "" }],
  evidence: [],
  rationale: "only arm",
  legacyNote: null,
});

describe("decision handlers", () => {
  it("record returns {record, replayed}; show and list read it back", () => {
    const r = decisionRecord(db, { goal: "goal", workstream: "demo", input: INPUT, author: "o" });
    expect(r.replayed).toBe(false);
    expect(Object.keys(r).sort()).toEqual(["record", "replayed"]);
    expect(
      decisionRecord(db, { goal: "goal", workstream: "demo", input: INPUT, author: "o" }).replayed,
    ).toBe(true);
    const show = decisionShow(db, { goal: "goal", workstream: "demo", setId: "s1" });
    expect(show).toMatchObject({ state: "decided", heads: [r.record.id] });
    expect(decisionList(db, { goal: "goal", workstream: "demo" })).toEqual({
      goal: "demo/goal",
      sets: [{ setId: "s1", state: "decided", heads: [r.record.id], revisions: 1 }],
    });
  });

  it("bad JSON, a qualified id, and a missing goal map to typed errors", () => {
    expect(() =>
      decisionRecord(db, { goal: "goal", workstream: "demo", input: "{", author: "o" }),
    ).toThrow(TypedRecordInputError);
    expect(() => decisionShow(db, { goal: "demo/goal", workstream: "demo", setId: "s1" })).toThrow(
      TypedRecordInputError,
    );
    expect(() => decisionList(db, { goal: "nope", workstream: "demo" })).toThrow(TaskNotFoundError);
    expect(new TypedRecordInputError("x").exitCode).toBe(2);
  });
});

describe("capabilities probe", () => {
  it("reports the DB path, stamps and segment versions without writing", () => {
    db.close();
    const before = statSync(dbPath).mtimeMs;
    expect(decisionCapabilities({ dbPath })).toEqual({
      dbPath,
      schema: 15,
      capture: 10,
      typedRecords: true,
      segmentRead: [2, 3],
      segmentWrite: 3,
    });
    expect(statSync(dbPath).mtimeMs).toBe(before);
  });

  it("a missing DB is reported, not created", () => {
    const ghost = join(dir, "nested", "none.db");
    expect(decisionCapabilities({ dbPath: ghost })).toMatchObject({
      typedRecords: false,
      schema: null,
    });
    expect(existsSync(join(dir, "nested"))).toBe(false);
  });
});

describe("landing handlers", () => {
  it("record and list through a fake git; list of a dead unit is TaskNotFoundError", () => {
    addTask(db, { workstream: "demo", localId: "unit", title: "u" });
    closeTask(db, "unit", { workstream: "demo", evidence: "ok" });
    const c = "c".repeat(40);
    const b = "b".repeat(40);
    const git = (_: string, args: readonly string[]) => {
      if (args[0] === "show-ref") return { status: 0, stdout: c };
      if (args[0] === "rev-parse") {
        const spec = String(args.at(-1)).slice(0, -"^{commit}".length);
        return { status: 0, stdout: spec.startsWith("c") ? c : b };
      }
      // c descends from b
      return {
        status: args[2] === b && args[3] === c ? 0 : args[2] === args[3] ? 0 : 1,
        stdout: "",
      };
    };
    const completion = readLandingCompletion(db, "demo/unit") ?? "";
    const r = landingRecord(db, {
      unit: "unit",
      workstream: "demo",
      repo: "/abs",
      target: "main",
      targetSha: c,
      completion,
      sourceSha: c,
      landedSha: c,
      baseSha: b,
      mode: "ancestor",
      author: "o",
      git,
    });
    expect(r.replayed).toBe(false);
    expect(landingList(db, { unit: "unit", workstream: "demo" })).toEqual({
      unit: "demo/unit",
      completion,
      receipts: [r.record],
    });
    expect(() => landingList(db, { unit: "ghost", workstream: "demo" })).toThrow(TaskNotFoundError);
  });
});
