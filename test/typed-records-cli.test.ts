// `mu decision record|show|list|capabilities` and `mu landing record|list`
// end to end through the commander tree (src/cli/decisions.ts,
// src/cli/landings.ts), with the exit-code envelope of src/cli/handle.ts:
// bad shape 2, missing live scope 3, stale CAS/completion or op conflict 4,
// unreadable Git/DB 5. Landing writes that reach Git are in
// typed-records-cli.integration.test.ts (real git).

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
import { TypedOpInvalidError } from "../src/apply.js";
import { decisionCapabilities } from "../src/cli/decisions.js";
import { setStdinReaderForTests } from "../src/cli/stdin.js";
import { classifyError } from "../src/cli.js";
import { openDb, RemoteWorkspaceDbError } from "../src/db.js";
import {
  DecisionHeadsConflictError,
  DecisionImportConflictError,
  readGoalNoteSnapshot,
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
import { addNote, addTask } from "../src/tasks/edit.js";
import { TaskNotFoundError } from "../src/tasks/errors.js";
import { closeTask } from "../src/tasks/lifecycle.js";
import { withEnv } from "./_env.js";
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
    [new TypedOpInvalidError("decision", "demo/g#x", "why"), 4],
    [new DecisionImportConflictError("demo/g", "s", "why"), 4],
    [new TypedRecordsUnavailableError("decision_sets"), 5],
    [new LandingGitError("x"), 5],
  ];
  for (const [err, exit] of cases)
    it(`${err.name} exits ${exit}`, () => {
      expect(classifyError(err).exitCode).toBe(exit);
    });
});

// ─── s4fix_records ─────────────────────────────────────────────────────

describe("mu decision record --import-legacy (sync #1, core #6)", () => {
  let notes: string[];
  let token: string;
  beforeEach(() => {
    const db = openDb({ path: dbPath });
    try {
      addNote(db, "goal", "JOIN [v1] one", { workstream: "demo", author: "mural" });
      addNote(db, "goal", "JOIN [v1] two", { workstream: "demo", author: "mural" });
      notes = (
        db
          .prepare(
            "SELECT hlc FROM ops WHERE entity = 'note' AND op = 'put' AND key LIKE 'demo/goal#%' ORDER BY hlc",
          )
          .all() as { hlc: string }[]
      ).map((r) => r.hlc);
      token = readGoalNoteSnapshot(db, "demo/goal");
    } finally {
      db.close();
    }
  });
  const rev = (legacyNote: string | undefined, rationale: string) => {
    const { setId: _s, parents: _p, ...rest } = JSON.parse(input({ legacyNote, rationale }));
    return rest;
  };
  const chain = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      setId: "s1",
      expectedNoteSnapshot: token,
      revisions: [rev(notes[0], "first"), rev(notes[1], "second")],
      ...over,
    });
  const importLegacy = (text: string, extra: string[] = []) => {
    setStdinReaderForTests(async () => text);
    return runCliJson(
      [
        "decision",
        "record",
        "goal",
        "-w",
        "demo",
        "--import-legacy",
        "--input",
        "-",
        "--author",
        "mural",
        ...extra,
        "--json",
      ],
      dbPath,
    );
  };

  it("imports the ordered chain and returns {records, replayed}; a rerun replays", async () => {
    const r = await importLegacy(chain());
    expect(r.exitCode ?? 0).toBe(0);
    expect(r.data.replayed).toBe(false);
    expect(r.data.records.map((x: { legacyNote: string }) => x.legacyNote)).toEqual(notes);
    expect(r.data.records[1].parents).toEqual([r.data.records[0].id]);
    const again = await importLegacy(chain());
    expect(again.data).toEqual({ records: r.data.records, replayed: true });
    const show = await runCliJson(
      ["decision", "show", "goal", "-w", "demo", "--set", "s1", "--json"],
      dbPath,
    );
    expect(show.data).toMatchObject({ state: "decided", heads: [r.data.records[1].id] });
  });

  it("takes the snapshot token from --expected-note-snapshot too", async () => {
    const { expectedNoteSnapshot: _t, ...rest } = JSON.parse(chain());
    const r = await importLegacy(JSON.stringify(rest), ["--expected-note-snapshot", token]);
    expect(r.exitCode ?? 0).toBe(0);
    const missing = await importLegacy(JSON.stringify(rest));
    expect(missing.exitCode).toBe(2);
    const clash = await importLegacy(chain(), ["--expected-note-snapshot", "0".repeat(64)]);
    expect(clash.exitCode).toBe(2);
  });

  it("a stale snapshot token is exit 4 and writes nothing", async () => {
    const r = await importLegacy(chain({ expectedNoteSnapshot: "0".repeat(64) }));
    expect(r.exitCode).toBe(4);
    expect(r.doc).toMatchObject({ error: "DecisionImportConflictError" });
    const list = await runCliJson(["decision", "list", "goal", "-w", "demo", "--json"], dbPath);
    expect(list.data.sets).toEqual([]);
  });

  it("a normal record with a legacyNote is exit 2", async () => {
    const r = await record(input({ legacyNote: notes[0] }));
    expect(r.exitCode).toBe(2);
  });
});

describe("capabilities and unreadable DBs (sync #4, core #7)", () => {
  it("refuses a remote workspace without MU_DB_PATH, like the writer", async () => {
    await withEnv("MU_DB_PATH", undefined, () =>
      withEnv("MU_REMOTE_WORKSPACE", "1", async () => {
        expect(() => decisionCapabilities()).toThrow(RemoteWorkspaceDbError);
      }),
    );
  });

  it("a corrupt DB is exit 5 for capabilities and landing list", async () => {
    const bad = join(dir, "bad.db");
    writeFileSync(bad, "this is not a sqlite database, just bytes ".repeat(200));
    const caps = await runCliJson(["decision", "capabilities", "--json"], bad);
    expect(caps.exitCode).toBe(5);
    const list = await runCliJson(["landing", "list", "unit", "-w", "demo", "--json"], bad);
    expect(list.exitCode).toBe(5);
  });

  it("probing a closed WAL-mode DB leaves no -wal or -shm sidecar", async () => {
    const sidecars = () => readdirSync(dir).filter((f) => /-(wal|shm)$/.test(f));
    expect(sidecars()).toEqual([]);
    const r = await runCliJson(["decision", "capabilities", "--json"], dbPath);
    expect(r.data).toMatchObject({ schema: 15, capture: 10, typedRecords: true });
    expect(sidecars()).toEqual([]);
  });

  it("a symlink to a DB with a live WAL reads the WAL, never the stale main file", async () => {
    const live = new Database(dbPath);
    try {
      live.pragma("journal_mode = WAL");
      live.pragma("wal_autocheckpoint = 0");
      // Committed in the WAL only: the main file still says 15/10.
      live.exec("UPDATE schema_version SET version = 14, capture_version = 9");
      const link = join(dir, "link.db");
      symlinkSync(dbPath, link);
      expect(decisionCapabilities({ dbPath })).toMatchObject({ schema: 14, capture: 9 });
      expect(decisionCapabilities({ dbPath: link })).toMatchObject({
        schema: 14,
        capture: 9,
        typedRecords: false,
      });
    } finally {
      live.close();
    }
  });

  it("an unreadable DB path (no permission, a directory) is exit 5, not a crash", async () => {
    const denied = join(dir, "denied.db");
    writeFileSync(denied, "");
    chmodSync(denied, 0o000);
    const a = await runCliJson(["decision", "capabilities", "--json"], denied);
    chmodSync(denied, 0o600);
    expect(a.exitCode).toBe(5);
    const folder = join(dir, "folder.db");
    mkdirSync(folder);
    const b = await runCliJson(["decision", "capabilities", "--json"], folder);
    expect(b.exitCode).toBe(5);
  });
});
