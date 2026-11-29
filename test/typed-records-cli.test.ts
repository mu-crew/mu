// `mu decision record|show|list|capabilities` and `mu landing record|list`
// end to end through the commander tree (src/cli/decisions.ts,
// src/cli/landings.ts), with the exit-code envelope of src/cli/handle.ts:
// bad shape 2, missing live scope 3, stale CAS/completion or op conflict 4,
// unreadable Git/DB 5. Landing writes that reach Git are in
// typed-records-cli.integration.test.ts (real git).

import { existsSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ActionBusyError,
  ActionConflictError,
  ActionContextInvalidError,
  ActionPendingError,
} from "../src/action-receipts.js";
import { setStdinReaderForTests } from "../src/cli/stdin.js";
import { classifyError } from "../src/cli.js";
import { openDb } from "../src/db.js";
import {
  DecisionHeadsConflictError,
  TypedRecordInputError,
  TypedRecordsUnavailableError,
} from "../src/decisions.js";
import {
  LandingCompletionStaleError,
  LandingGitError,
  LandingVerificationError,
  readLandingCompletion,
} from "../src/landings.js";
import { OpConflictError } from "../src/segment-compare.js";
import { addTask } from "../src/tasks/edit.js";
import { TaskNotFoundError } from "../src/tasks/errors.js";
import { closeTask } from "../src/tasks/lifecycle.js";
import { rmFixtureDir } from "./_fs.js";
import { runCli, runCliJson } from "./_runCli.js";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-typed-cli-"));
  dbPath = join(dir, "mu.db");
  const db = openDb({ path: dbPath });
  addTask(db, { workstream: "demo", localId: "goal", title: "goal" });
  addTask(db, { workstream: "demo", localId: "unit", title: "unit" });
  closeTask(db, "unit", { workstream: "demo", evidence: "ok" });
  db.close();
});

afterEach(() => {
  setStdinReaderForTests(null);
  rmFixtureDir(dir);
});

const input = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    setId: "s1",
    parents: [],
    candidates: ["task:demo/a", "task:demo/b"],
    dispositions: [
      { ref: "task:demo/a", verdict: "keep", reason: "" },
      { ref: "task:demo/b", verdict: "drop", reason: "slower" },
    ],
    evidence: [],
    rationale: "a wins",
    legacyNote: null,
    ...over,
  });

const record = (text: string, goal = "goal") => {
  setStdinReaderForTests(async () => text);
  return runCliJson(
    ["decision", "record", goal, "-w", "demo", "--input", "-", "--author", "o", "--json"],
    dbPath,
  );
};

describe("mu decision", () => {
  it("record reads stdin and returns {record, replayed}; the same body replays", async () => {
    const r = await record(input());
    expect(r.exitCode ?? 0).toBe(0);
    expect(r.data.replayed).toBe(false);
    expect(r.data.record).toMatchObject({ goal: "demo/goal", setId: "s1", author: "o" });
    expect(r.data.record.id).toMatch(/^[0-9a-f]{64}$/);
    const again = await record(input());
    expect(again.data).toEqual({ record: r.data.record, replayed: true });
  });

  it("show and list read the record back; human output names the state and heads", async () => {
    const { data } = await record(input());
    const show = await runCliJson(
      ["decision", "show", "goal", "-w", "demo", "--set", "s1", "--json"],
      dbPath,
    );
    expect(show.exitCode ?? 0).toBe(0);
    expect(show.data).toMatchObject({ state: "decided", heads: [data.record.id] });
    expect(show.data.hlcById[data.record.id]).toEqual(expect.any(String));
    const list = await runCliJson(["decision", "list", "demo/goal", "--json"], dbPath);
    expect(list.data).toEqual({
      goal: "demo/goal",
      sets: [{ setId: "s1", state: "decided", heads: [data.record.id], revisions: 1 }],
    });
    const human = await runCli(["decision", "show", "goal", "-w", "demo", "--set", "s1"], dbPath);
    expect(human.exitCode ?? 0).toBe(0);
    expect(human.stdout).toContain("decided");
    expect(human.stdout).toContain(data.record.id.slice(0, 12));
  });

  it("a second root against an existing head is a stale CAS: exit 4", async () => {
    await record(input());
    const r = await record(input({ rationale: "b wins after all" }));
    expect(r.exitCode).toBe(4);
    expect(r.doc).toMatchObject({ ok: false, exit: 4, error: "DecisionHeadsConflictError" });
  });

  it("bad JSON or a bad shape is exit 2; a missing --author is a usage error", async () => {
    expect((await record("{")).exitCode).toBe(2);
    expect((await record(input({ rationale: "  " }))).exitCode).toBe(2);
    setStdinReaderForTests(async () => input());
    const r = await runCliJson(
      ["decision", "record", "goal", "-w", "demo", "--input", "-", "--json"],
      dbPath,
    );
    expect(r.exitCode).toBe(2);
  });

  it("a goal that is not a live task is exit 3", async () => {
    expect((await record(input(), "ghost")).exitCode).toBe(3);
    const show = await runCliJson(
      ["decision", "show", "ghost", "-w", "demo", "--set", "s1", "--json"],
      dbPath,
    );
    expect(show.exitCode).toBe(3);
    const list = await runCliJson(["decision", "list", "goal", "-w", "nows", "--json"], dbPath);
    expect(list.exitCode).toBe(3);
  });

  it("capabilities reports stamps read-only, without handle(): nothing is written", async () => {
    const before = statSync(dbPath).mtimeMs;
    // SQLite's WAL side files appear on any reader's open; nothing else may.
    const files = (): string[] =>
      readdirSync(dir)
        .filter((f) => !/-(wal|shm)$/.test(f))
        .sort();
    const filesBefore = files();
    const r = await runCliJson(["decision", "capabilities", "--json"], dbPath);
    expect(r.exitCode ?? 0).toBe(0);
    expect(r.data).toEqual({
      dbPath,
      schema: 15,
      capture: 10,
      typedRecords: true,
      segmentRead: [2, 3],
      segmentWrite: 3,
    });
    expect(statSync(dbPath).mtimeMs).toBe(before);
    expect(files()).toEqual(filesBefore);
  });

  it("capabilities on a v14 DB reports no typed records and does not migrate it", async () => {
    const raw = new Database(dbPath);
    raw.exec(
      "DROP TABLE decision_sets; UPDATE schema_version SET version = 14, capture_version = 9",
    );
    raw.close();
    const r = await runCliJson(["decision", "capabilities", "--json"], dbPath);
    expect(r.data).toMatchObject({ schema: 14, capture: 9, typedRecords: false });
    const after = new Database(dbPath, { readonly: true });
    try {
      expect(after.prepare("SELECT version FROM schema_version").get()).toEqual({ version: 14 });
      expect(
        after.prepare("SELECT 1 FROM sqlite_master WHERE name = 'decision_sets'").get(),
      ).toBeUndefined();
    } finally {
      after.close();
    }
  });

  it("capabilities on a missing DB reports it and creates nothing", async () => {
    const ghost = join(dir, "nested", "none.db");
    const r = await runCliJson(["decision", "capabilities", "--json"], ghost);
    expect(r.exitCode ?? 0).toBe(0);
    expect(r.data).toMatchObject({ dbPath: ghost, schema: null, typedRecords: false });
    expect(existsSync(join(dir, "nested"))).toBe(false);
    const human = await runCli(["decision", "capabilities"], ghost);
    expect(human.stdout).toContain("typed records: no");
  });
});

describe("mu landing", () => {
  const landing = (unit: string, completion: string, extra: string[] = []) =>
    runCliJson(
      [
        "landing",
        "record",
        unit,
        "-w",
        "demo",
        "--repo",
        join(dir, "repo"),
        "--target",
        "main",
        "--target-sha",
        "a".repeat(40),
        "--completion",
        completion,
        "--source-sha",
        "b".repeat(40),
        "--landed-sha",
        "b".repeat(40),
        "--mode",
        "ancestor",
        "--author",
        "o",
        ...extra,
        "--json",
      ],
      dbPath,
    );

  const completionOf = (unit: string): string => {
    const db = openDb({ path: dbPath });
    try {
      return readLandingCompletion(db, `demo/${unit}`) ?? "";
    } finally {
      db.close();
    }
  };

  it("list returns the current completion and its receipts", async () => {
    const r = await runCliJson(["landing", "list", "unit", "-w", "demo", "--json"], dbPath);
    expect(r.exitCode ?? 0).toBe(0);
    expect(r.data).toEqual({ unit: "demo/unit", completion: completionOf("unit"), receipts: [] });
    const human = await runCli(["landing", "list", "unit", "-w", "demo"], dbPath);
    expect(human.stdout).toContain("no landing receipts");
  });

  it("a stale completion (the unit is not CLOSED/done) is exit 4 before Git", async () => {
    const r = await landing("goal", "001764000000000.000000.m");
    expect(r.exitCode).toBe(4);
    expect(r.doc).toMatchObject({ error: "LandingCompletionStaleError" });
  });

  it("a bad --mode or --completion is exit 2; a missing unit is exit 3", async () => {
    const completion = completionOf("unit");
    expect((await landing("unit", completion, ["--mode", "squash"])).exitCode).toBe(2);
    expect((await landing("unit", "not-an-hlc")).exitCode).toBe(2);
    expect((await landing("ghost", completion)).exitCode).toBe(3);
    const list = await runCliJson(["landing", "list", "ghost", "-w", "demo", "--json"], dbPath);
    expect(list.exitCode).toBe(3);
  });
});

describe("classifyError: the typed-record and action error classes", () => {
  const receipt = {} as never;
  const cases: [Error, number][] = [
    [new TypedRecordInputError("x"), 2],
    [new ActionContextInvalidError("x"), 2],
    [new TaskNotFoundError("t"), 3],
    [new DecisionHeadsConflictError("demo/g", "s", [], ["a"]), 4],
    [new LandingCompletionStaleError("demo/u", "h", null), 4],
    [new LandingVerificationError("x"), 4],
    [new ActionConflictError("id", "why"), 4],
    [new ActionBusyError("id"), 4],
    [new ActionPendingError("id", "detail", receipt), 4],
    [new OpConflictError("m", "h", "detail"), 4],
    [new TypedRecordsUnavailableError("decision_sets"), 5],
    [new LandingGitError("x"), 5],
  ];
  for (const [err, exit] of cases)
    it(`${err.name} exits ${exit}`, () => {
      expect(classifyError(err).exitCode).toBe(exit);
    });
});
