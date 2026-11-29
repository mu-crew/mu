// Tests for src/db.ts — verifies the schema, idempotency, pragmas,
// view semantics, and FK cascade behaviour.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyError } from "../src/cli/handle.js";
import { type Db, defaultDbPath, openDb, SchemaTooOldError } from "../src/db.js";
import { withCaptureSuppressed } from "../src/op-context.js";
import { TaskNotFoundError } from "../src/tasks/errors.js";
import { DEFAULT_SUBSTATE, type TaskStatus } from "../src/tasks/status.js";
import { addBlockEdge, addTask } from "../src/tasks.js";

// This file pins openDb on fresh files: opt out of the template copy (test/_setup-db.ts).
vi.unmock("../src/db.js");

describe("openDb", () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "mu-test-"));
    dbPath = join(tempDir, "mu.db");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates the parent directory and opens the file", () => {
    const nested = join(tempDir, "nested", "deeper", "mu.db");
    const db = openDb({ path: nested });
    db.close();
    expect(existsSync(dirname(nested))).toBe(true);
  });

  it("applies exactly the 37 v15 tables", () => {
    const db = openDb({ path: dbPath });
    const tables = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((r) => r.name);
    expect(tables).toEqual([
      "action_receipts",
      "agent_settles",
      "agents",
      "carrier_jobs",
      "checks",
      "decision_sets",
      "delegate_calls",
      "effects",
      "hook_acks",
      "hook_turns",
      "host_channels",
      "host_profiles",
      "hosts",
      "human_needs",
      "keep_driving",
      "landing_receipts",
      "machine_identity",
      "op_ctx",
      "op_dying",
      "ops",
      "plugins",
      "remote_recovery",
      "schema_version",
      "spawn_receipts",
      "sync_fingerprints",
      "sync_peers",
      "task_auto",
      "task_edges",
      "task_notes",
      "task_substates",
      "tasks",
      "wait_action_receipts",
      "wait_cursors",
      "wait_registrations",
      "wait_resumes",
      "workstreams",
      "worktrees",
    ]);
    expect(tables).toHaveLength(37);
    expect([...tables].sort()).toEqual(tables);
    // The literal 15 is a deliberate pin: bumping the schema must touch this test.
    const v = (
      db.prepare("SELECT version FROM schema_version WHERE id = 1").get() as { version: number }
    ).version;
    expect(v).toBe(15);
    db.close();
  });

  it("a fresh DB stamps version 15 and seeds machine_identity", () => {
    const db = openDb({ path: dbPath });
    const v = (
      db.prepare("SELECT version FROM schema_version WHERE id = 1").get() as { version: number }
    ).version;
    expect(v).toBe(15);
    const ids = db.prepare("SELECT machine_id FROM machine_identity").all() as {
      machine_id: string;
    }[];
    expect(ids).toHaveLength(1);
    db.close();
  });

  it("ops has the v10 column set, the op CHECK, and UNIQUE (machine_id, hlc)", () => {
    const db = openDb({ path: dbPath });
    const cols = (
      db.prepare("PRAGMA table_info(ops)").all() as { name: string; notnull: number }[]
    ).map((c) => c.name);
    expect(cols).toEqual([
      "seq",
      "hlc",
      "machine_id",
      "group_id",
      "actor",
      "intent",
      "entity",
      "key",
      "op",
      "payload",
      "created_at",
      "actor_session",
      "actor_anchor",
      "actor_role",
      "action_context",
    ]);

    const insert = (op: string, hlc: string): void => {
      db.prepare(
        `INSERT INTO ops (hlc, machine_id, group_id, actor, intent, entity, key, op, payload, created_at)
         VALUES (?, 'm1', 'g1', 'tester', 'task.add', 'task', 'ws/t1', ?, '{}', '2026-01-01T00:00:00.000Z')`,
      ).run(hlc, op);
    };

    insert("put", "h1");
    insert("del", "h2");
    // CHECK (op IN ('put','del'))
    expect(() => insert("patch", "h3")).toThrow(/CHECK constraint/i);
    // UNIQUE (machine_id, hlc) — the idempotent-ingest lever.
    expect(() => insert("put", "h1")).toThrow(/UNIQUE constraint/i);
    // A different machine may reuse the same hlc string.
    db.prepare(
      `INSERT INTO ops (hlc, machine_id, group_id, entity, key, op, payload, created_at)
       VALUES ('h1', 'm2', 'g2', 'task', 'ws/t1', 'put', '{}', '2026-01-01T00:00:00.000Z')`,
    ).run();

    // seq is the AUTOINCREMENT append cursor.
    const seqs = (db.prepare("SELECT seq FROM ops ORDER BY seq").all() as { seq: number }[]).map(
      (r) => r.seq,
    );
    expect(seqs).toEqual([1, 2, 3]);
    db.close();
  });

  it("sync_peers keys on machine_id and defaults the watermark to 0", () => {
    const db = openDb({ path: dbPath });
    const cols = (db.prepare("PRAGMA table_info(sync_peers)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toEqual(["machine_id", "last_applied_seq", "last_seen_at"]);
    db.prepare("INSERT INTO sync_peers (machine_id) VALUES ('peer-a')").run();
    const row = db.prepare("SELECT last_applied_seq, last_seen_at FROM sync_peers").get() as {
      last_applied_seq: number;
      last_seen_at: string | null;
    };
    expect(row).toEqual({ last_applied_seq: 0, last_seen_at: null });
    expect(() => db.prepare("INSERT INTO sync_peers (machine_id) VALUES ('peer-a')").run()).toThrow(
      /UNIQUE constraint/i,
    );
    db.close();
  });

  it("indexes ops on hlc, (entity,key), group_id and (machine_id,entity,hlc)", () => {
    const db = openDb({ path: dbPath });
    const idx = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='ops' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((r) => r.name);
    expect(idx).toEqual([
      "idx_ops_entity_key",
      "idx_ops_group",
      "idx_ops_hlc",
      "idx_ops_machine_entity_hlc",
    ]);
    db.close();
  });

  it("seeds exactly one machine_identity row on a fresh DB", () => {
    const db = openDb({ path: dbPath });
    const rows = db
      .prepare("SELECT machine_id, hostname, created_at FROM machine_identity")
      .all() as {
      machine_id: string;
      hostname: string | null;
      created_at: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.machine_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(rows[0]?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    db.close();
  });

  it("does not insert a second machine_identity row when reopened", () => {
    const db1 = openDb({ path: dbPath });
    const first = db1.prepare("SELECT machine_id FROM machine_identity WHERE id = 1").get() as {
      machine_id: string;
    };
    db1.close();

    const db2 = openDb({ path: dbPath });
    const rows = db2.prepare("SELECT machine_id FROM machine_identity").all() as {
      machine_id: string;
    }[];
    expect(rows).toEqual([first]);
    db2.close();
  });

  it("leaves ops and sync_peers empty after openDb", () => {
    const db = openDb({ path: dbPath });
    expect((db.prepare("SELECT COUNT(*) AS count FROM ops").get() as { count: number }).count).toBe(
      0,
    );
    const count = (
      db.prepare("SELECT COUNT(*) AS count FROM sync_peers").get() as {
        count: number;
      }
    ).count;
    expect(count).toBe(0);
    db.close();
  });

  it("refuses a v10 DB with SchemaTooOldError (openDb runs no migration)", () => {
    // The version gate runs before schema application, so a minimal
    // version-stamped fixture proves the breaking v10 → v14 boundary.
    {
      const raw = new Database(dbPath);
      raw.exec(
        `CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
         INSERT INTO schema_version (id, version) VALUES (1, 10);`,
      );
      raw.close();
    }

    let thrown: unknown;
    try {
      openDb({ path: dbPath });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(SchemaTooOldError);
    if (!(thrown instanceof SchemaTooOldError)) throw new Error("expected SchemaTooOldError");
    expect(thrown.detectedVersion).toBe(10);
    expect(thrown.requiredVersion).toBe(14);
    // Typed-error → exit-code map: 4 (conflict).
    expect(classifyError(thrown)).toEqual({ label: "conflict", exitCode: 4 });
    // The v10 DB is left untouched — no v12 tables were created under it.
    const raw2 = new Database(dbPath);
    const names = (
      raw2.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((r) => r.name);
    raw2.close();
    expect(names).toEqual(["schema_version"]);
  });

  it("leaves a refused v10 DB byte-for-byte untouched (no WAL switch, no -wal/-shm)", () => {
    {
      const raw = new Database(dbPath);
      raw.exec(
        `CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
         INSERT INTO schema_version (id, version) VALUES (1, 10);`,
      );
      raw.close();
    }
    const before = readFileSync(dbPath);
    expect(() => openDb({ path: dbPath })).toThrow(SchemaTooOldError);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
  });

  it("refuses a mu 4 (v13) DB untouched: only the state import reads one (spec D5)", () => {
    const fixture = join(__dirname, "fixtures", "v13-populated.db.gz");
    writeFileSync(dbPath, gunzipSync(readFileSync(fixture)));
    const before = readFileSync(dbPath);
    let thrown: unknown;
    try {
      openDb({ path: dbPath });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(SchemaTooOldError);
    expect(thrown).toMatchObject({ detectedVersion: 13, requiredVersion: 14 });
    expect((thrown as Error).message).toContain("mu 5 imports");
    expect(classifyError(thrown)).toEqual({ label: "conflict", exitCode: 4 });
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
  });

  it("still rejects ancient (pre-v5) DBs with SchemaTooOldError", () => {
    {
      const raw = new Database(dbPath);
      raw.exec(
        `CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
         INSERT INTO schema_version (id, version) VALUES (1, 4);`,
      );
      raw.close();
    }
    expect(() => openDb({ path: dbPath })).toThrow(SchemaTooOldError);
  });

  it("tasks FK accepts only OPEN, IN_PROGRESS, and CLOSED", () => {
    const db = openDb({ path: dbPath });
    db.prepare("INSERT INTO workstreams (name, created_at) VALUES ('ws', '2026-01-01')").run();
    const insert = db.prepare(
      `INSERT INTO tasks
         (workstream_id, local_id, title, status, substate, impact, effort_days, created_at, updated_at)
       VALUES ((SELECT id FROM workstreams WHERE name = 'ws'), ?, ?, ?, ?, 50, 1, '2026-01-01', '2026-01-01')`,
    );
    const defaults = { OPEN: "todo", IN_PROGRESS: "active", CLOSED: "done" } as const;
    for (const [status, substate] of Object.entries(defaults)) {
      expect(() => insert.run(status.toLowerCase(), status, status, substate)).not.toThrow();
    }
    // The retired v9 statuses have no row in task_substates, whatever
    // substate is paired with them.
    for (const status of ["REJECTED", "DEFERRED"]) {
      expect(() => insert.run(status.toLowerCase(), status, status, "todo")).toThrow(
        /FOREIGN KEY/i,
      );
    }
    db.close();
  });

  it("creates the ready/blocked/blockers/goals views", () => {
    const db = openDb({ path: dbPath });
    const views = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='view' ORDER BY name").all() as {
        name: string;
      }[]
    ).map((r) => r.name);
    expect(views).toEqual(["blockers", "blocked", "goals", "ready"].sort());
    db.close();
  });

  it("a fresh DB has host_profiles.attach (nullable), and reopening it runs no DDL", () => {
    const db = openDb({ path: dbPath });
    const col = db
      .prepare(
        "SELECT type, \"notnull\" AS nn FROM pragma_table_info('host_profiles') WHERE name = 'attach'",
      )
      .get();
    db.close();
    expect(col).toEqual({ type: "TEXT", nn: 0 });
    const cookie = () => {
      const raw = new Database(dbPath, { readonly: true });
      const v = raw.pragma("schema_version", { simple: true });
      raw.close();
      return v;
    };
    const before = cookie();
    openDb({ path: dbPath }).close();
    expect(cookie()).toBe(before);
  });

  it("reopening an up-to-date DB runs no DDL (schema cookie unchanged)", () => {
    openDb({ path: dbPath }).close();
    const cookie = () => {
      const raw = new Database(dbPath, { readonly: true });
      const v = raw.pragma("schema_version", { simple: true });
      raw.close();
      return v;
    };
    const before = cookie();
    for (let i = 0; i < 3; i++) openDb({ path: dbPath }).close();
    expect(cookie()).toBe(before);
  });

  it("opens an up-to-date DB while another connection holds the write lock", () => {
    openDb({ path: dbPath }).close();
    const writer = new Database(dbPath);
    writer.exec("BEGIN IMMEDIATE");
    try {
      const started = Date.now();
      const db = openDb({ path: dbPath });
      db.close();
      // The old path queued behind the writer for busy_timeout (5 s).
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
  });

  it("recreates a view whose stored definition differs from this build", () => {
    openDb({ path: dbPath }).close();
    const raw = new Database(dbPath);
    raw.exec("DROP VIEW ready; CREATE VIEW ready AS SELECT * FROM tasks WHERE 0");
    raw.exec("DROP VIEW goals");
    raw.exec("DROP INDEX idx_ops_group");
    raw.exec("DELETE FROM task_substates WHERE substate = 'parked'");
    raw.close();

    const db = openDb({ path: dbPath });
    const sqlOf = (name: string) =>
      (
        db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name) as
          | { sql: string }
          | undefined
      )?.sql;
    expect(sqlOf("ready")).toContain("NOT EXISTS");
    expect(sqlOf("goals")).toContain("CREATE VIEW goals");
    expect(sqlOf("idx_ops_group")).toContain("group_id");
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM task_substates WHERE substate = 'parked'").get(),
    ).toEqual({ n: 1 });
    db.close();
  });

  it("enables WAL journal mode", () => {
    const db = openDb({ path: dbPath });
    const mode = db.pragma("journal_mode", { simple: true });
    expect(mode).toBe("wal");
    db.close();
  });

  it("enables foreign_keys", () => {
    const db = openDb({ path: dbPath });
    const fk = db.pragma("foreign_keys", { simple: true });
    expect(fk).toBe(1);
    db.close();
  });

  it("is idempotent — opening twice does not error and does not duplicate", () => {
    const db1 = openDb({ path: dbPath });
    db1.close();
    const db2 = openDb({ path: dbPath });
    const tables = (
      db2
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((r) => r.name);
    expect(tables).toEqual([
      "action_receipts",
      "agent_settles",
      "agents",
      "carrier_jobs",
      "checks",
      "decision_sets",
      "delegate_calls",
      "effects",
      "hook_acks",
      "hook_turns",
      "host_channels",
      "host_profiles",
      "hosts",
      "human_needs",
      "keep_driving",
      "landing_receipts",
      "machine_identity",
      "op_ctx",
      "op_dying",
      "ops",
      "plugins",
      "remote_recovery",
      "schema_version",
      "spawn_receipts",
      "sync_fingerprints",
      "sync_peers",
      "task_auto",
      "task_edges",
      "task_notes",
      "task_substates",
      "tasks",
      "wait_action_receipts",
      "wait_cursors",
      "wait_registrations",
      "wait_resumes",
      "workstreams",
      "worktrees",
    ]);
    db2.close();
  });

  it("preserves data across reopen", () => {
    const db1 = openDb({ path: dbPath });
    insertTask(db1, { id: "spec", title: "Spec", impact: 80, effortDays: 1 });
    db1.close();
    const db2 = openDb({ path: dbPath });
    const rows = db2.prepare("SELECT local_id FROM tasks").all() as { local_id: string }[];
    expect(rows.map((r) => r.local_id)).toEqual(["spec"]);
    db2.close();
  });

  it("ready view returns OPEN tasks with no blockers", () => {
    const db = openDb({ path: dbPath });
    insertTask(db, { id: "a", title: "A", impact: 50, effortDays: 1 });
    const rows = db.prepare("SELECT local_id FROM ready").all() as { local_id: string }[];
    expect(rows.map((r) => r.local_id)).toEqual(["a"]);
    db.close();
  });

  it("blocked view returns OPEN tasks with open blockers; ready excludes them", () => {
    const db = openDb({ path: dbPath });
    insertTask(db, { id: "a", title: "A", impact: 50, effortDays: 1 });
    insertTask(db, { id: "b", title: "B", impact: 50, effortDays: 1 });
    insertEdge(db, "a", "b");
    const ready = (db.prepare("SELECT local_id FROM ready").all() as { local_id: string }[]).map(
      (r) => r.local_id,
    );
    const blocked = (
      db.prepare("SELECT local_id FROM blocked").all() as { local_id: string }[]
    ).map((r) => r.local_id);
    expect(ready).toEqual(["a"]);
    expect(blocked).toEqual(["b"]);
    db.close();
  });

  it("CLOSED blocker unblocks dependent in ready view", () => {
    const db = openDb({ path: dbPath });
    insertTask(db, { id: "a", title: "A", impact: 50, effortDays: 1 });
    insertTask(db, { id: "b", title: "B", impact: 50, effortDays: 1 });
    insertEdge(db, "a", "b");
    // Suppressed: seeding a CLOSED blocker, not testing the local close guards.
    withCaptureSuppressed(db, () =>
      db.prepare("UPDATE tasks SET status = 'CLOSED', substate = 'done' WHERE local_id='a'").run(),
    );
    void taskIdByLocalId; // silence "unused" warning when this test path doesn't hit it
    const ready = (
      db.prepare("SELECT local_id FROM ready ORDER BY local_id").all() as {
        local_id: string;
      }[]
    ).map((r) => r.local_id);
    expect(ready).toEqual(["b"]);
    db.close();
  });

  it("goals view returns tasks with no outgoing edges", () => {
    const db = openDb({ path: dbPath });
    insertTask(db, { id: "a", title: "A", impact: 50, effortDays: 1 });
    insertTask(db, { id: "b", title: "B", impact: 50, effortDays: 1 });
    insertTask(db, { id: "c", title: "C", impact: 50, effortDays: 1 });
    insertEdge(db, "a", "b");
    insertEdge(db, "b", "c");
    const goals = (
      db.prepare("SELECT local_id FROM goals ORDER BY local_id").all() as {
        local_id: string;
      }[]
    ).map((r) => r.local_id);
    // c has no outgoing edges (nothing depends on it being a blocker), so it's a goal.
    expect(goals).toEqual(["c"]);
    db.close();
  });

  it("cascade-deletes edges and notes when a task is deleted", () => {
    const db = openDb({ path: dbPath });
    insertTask(db, { id: "a", title: "A", impact: 50, effortDays: 1 });
    insertTask(db, { id: "b", title: "B", impact: 50, effortDays: 1 });
    insertEdge(db, "a", "b");
    insertNote(db, "a", "alice", "starting work");
    insertNote(db, "a", "alice", "finished part 1");

    const aId = taskIdByLocalId(db, "a");
    db.prepare("DELETE FROM tasks WHERE id = ?").run(aId);

    const edges = db.prepare("SELECT * FROM task_edges").all();
    const notes = db.prepare("SELECT * FROM task_notes").all();
    expect(edges).toEqual([]);
    expect(notes).toEqual([]);
    db.close();
  });

  it("rejects impact outside 1..100", () => {
    const db = openDb({ path: dbPath });
    expect(() => insertTask(db, { id: "x", title: "X", impact: 0, effortDays: 1 })).toThrow();
    expect(() => insertTask(db, { id: "y", title: "Y", impact: 101, effortDays: 1 })).toThrow();
    db.close();
  });

  it("rejects effort_days <= 0", () => {
    const db = openDb({ path: dbPath });
    expect(() => insertTask(db, { id: "x", title: "X", impact: 50, effortDays: 0 })).toThrow();
    expect(() => insertTask(db, { id: "y", title: "Y", impact: 50, effortDays: -1 })).toThrow();
    db.close();
  });

  it("rejects unknown task status", () => {
    const db = openDb({ path: dbPath });
    ensureTestWorkstream(db, "test");
    const wsId = (
      db.prepare("SELECT id FROM workstreams WHERE name = ?").get("test") as {
        id: number;
      }
    ).id;
    expect(() =>
      db
        .prepare(
          `INSERT INTO tasks (workstream_id, local_id, title, status, substate, impact, effort_days, created_at, updated_at)
         VALUES (?, 'x', 'X', 'BOGUS', 'todo', 50, 1, datetime('now'), datetime('now'))`,
        )
        .run(wsId),
    ).toThrow(/FOREIGN KEY/);
    db.close();
  });

  it("rejects self-referential edges", () => {
    const db = openDb({ path: dbPath });
    insertTask(db, { id: "a", title: "A", impact: 50, effortDays: 1 });
    expect(() => insertEdge(db, "a", "a")).toThrow();
    db.close();
  });

  // Two complementary assertions for the "can't point an edge at a
  // non-existent task" contract. The original single test routed both
  // through an `insertEdge` helper that swallowed the SDK's
  // "task not found" lookup error and synthesised a raw INSERT with
  // surrogate id -999999 to coerce SQLite's FK error — so it passed for
  // the wrong reason (a regression that, say, removed the typed
  // TaskNotFoundError throw would have left the synthetic-FK path
  // happily green). Split into:
  //   (a) direct DB-level FK: raw INSERT into task_edges with a bogus
  //       surrogate id MUST raise SQLite's FOREIGN KEY error. Pins the
  //       schema's `REFERENCES tasks (id)` constraint.
  //   (b) SDK-level path: addBlockEdge MUST raise the typed
  //       TaskNotFoundError BEFORE any SQL runs, so callers get exit-3
  //       semantics and an actionable error rather than a generic SQL
  //       failure. Pins the resolver's early-throw behaviour.
  it("FK constraint blocks edges with a bogus tasks.id surrogate", () => {
    const db = openDb({ path: dbPath });
    insertTask(db, { id: "a", title: "A", impact: 50, effortDays: 1 });
    const aId = taskIdByLocalId(db, "a");
    expect(() =>
      db
        .prepare(
          `INSERT INTO task_edges (from_task_id, to_task_id, created_at)
           VALUES (?, ?, datetime('now'))`,
        )
        .run(aId, 999999),
    ).toThrow(/FOREIGN KEY/);
    db.close();
  });

  it("addBlockEdge throws TaskNotFoundError for an unknown local_id", () => {
    const db = openDb({ path: dbPath });
    addTask(db, {
      localId: "a",
      workstream: "test",
      title: "A",
      impact: 50,
      effortDays: 1,
    });
    expect(() => addBlockEdge(db, "test", "a", "ghost")).toThrowError(TaskNotFoundError);
    db.close();
  });

  it("agent insert and basic CRUD round-trip", () => {
    const db = openDb({ path: dbPath });
    ensureTestWorkstream(db, "auth");
    const wsId = (
      db.prepare("SELECT id FROM workstreams WHERE name = ?").get("auth") as {
        id: number;
      }
    ).id;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO agents (name, workstream_id, cli, pane_id, status, role, tab, created_at, updated_at)
       VALUES (@name, @ws, @cli, @pane, @status, @role, @tab, @t, @t)`,
    ).run({
      name: "alice",
      ws: wsId,
      cli: "pi",
      pane: "%15",
      status: "spawning",
      role: "full-access",
      tab: "Backend",
      t: now,
    });
    const row = db
      .prepare(
        `SELECT a.name AS name, ws.name AS workstream, a.cli AS cli, a.pane_id AS pane_id, a.status AS status
           FROM agents a JOIN workstreams ws ON ws.id = a.workstream_id WHERE a.name = 'alice'`,
      )
      .get() as {
      name: string;
      workstream: string;
      cli: string;
      pane_id: string;
      status: string;
    };
    expect(row).toMatchObject({
      name: "alice",
      workstream: "auth",
      cli: "pi",
      pane_id: "%15",
    });
    db.close();
  });
});

describe("defaultDbPath", () => {
  // Helper: env var removal must use `delete` because assigning `undefined`
  // coerces to the literal string "undefined" in process.env.
  function withEnv(key: string, value: string | undefined, fn: () => void): void {
    const original = process.env[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
    try {
      fn();
    } finally {
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    }
  }

  it("respects MU_DB_PATH env var", () => {
    withEnv("MU_DB_PATH", "/tmp/some-mu.db", () => {
      expect(defaultDbPath()).toBe("/tmp/some-mu.db");
    });
  });

  it("falls back to XDG state path (~/.local/state/mu5/mu.db) when no env var is set", () => {
    withEnv("MU_DB_PATH", undefined, () => {
      withEnv("MU_STATE_DIR", undefined, () => {
        withEnv("XDG_STATE_HOME", undefined, () => {
          const path = defaultDbPath();
          expect(path).toMatch(/\.local\/state\/mu5\/mu\.db$/);
        });
      });
    });
  });

  it("honors XDG_STATE_HOME", () => {
    withEnv("MU_DB_PATH", undefined, () => {
      withEnv("MU_STATE_DIR", undefined, () => {
        withEnv("XDG_STATE_HOME", "/custom/xdg", () => {
          expect(defaultDbPath()).toBe("/custom/xdg/mu5/mu.db");
        });
      });
    });
  });

  it("ignores an empty or relative XDG_STATE_HOME (XDG spec), never a cwd-relative path", () => {
    withEnv("MU_DB_PATH", undefined, () => {
      withEnv("MU_STATE_DIR", undefined, () => {
        for (const value of ["", "rel/state"]) {
          withEnv("XDG_STATE_HOME", value, () => {
            expect(defaultDbPath()).toBe(join(homedir(), ".local", "state", "mu5", "mu.db"));
          });
        }
      });
    });
  });

  it("honors MU_STATE_DIR over XDG_STATE_HOME", () => {
    withEnv("MU_DB_PATH", undefined, () => {
      withEnv("MU_STATE_DIR", "/explicit/mu", () => {
        withEnv("XDG_STATE_HOME", "/custom/xdg", () => {
          expect(defaultDbPath()).toBe("/explicit/mu/mu.db");
        });
      });
    });
  });

  it("MU_DB_PATH wins over everything", () => {
    withEnv("MU_DB_PATH", "/from/env.db", () => {
      withEnv("MU_STATE_DIR", "/explicit/mu", () => {
        withEnv("XDG_STATE_HOME", "/custom/xdg", () => {
          expect(defaultDbPath()).toBe("/from/env.db");
        });
      });
    });
  });
});

// ─── Test helpers ───────────────────────────────────────────────────────

interface InsertTaskInput {
  id: string;
  title: string;
  impact: number;
  effortDays: number;
  status?: string;
}

function insertTask(db: Db, input: InsertTaskInput): void {
  // v5: tasks references workstream_id (INTEGER FK) and uses INTEGER
  // PK on tasks.id. Helpers translate the test fixture's operator-facing
  // strings to surrogate ids on the way in.
  ensureTestWorkstream(db, "test");
  const wsId = (
    db.prepare("SELECT id FROM workstreams WHERE name = ?").get("test") as {
      id: number;
    }
  ).id;
  db.prepare(
    `INSERT INTO tasks (workstream_id, local_id, title, status, substate, impact, effort_days, created_at, updated_at)
     VALUES (?, @id, @title, @status, @substate, @impact, @effort_days, datetime('now'), datetime('now'))`,
  ).run(wsId, {
    id: input.id,
    title: input.title,
    status: input.status ?? "OPEN",
    substate: DEFAULT_SUBSTATE[(input.status ?? "OPEN") as TaskStatus] ?? "todo",
    impact: input.impact,
    effort_days: input.effortDays,
  });
}

function ensureTestWorkstream(db: Db, name: string): void {
  db.prepare(
    "INSERT INTO workstreams (name, created_at) SELECT ?, datetime('now') WHERE NOT EXISTS (SELECT 1 FROM workstreams WHERE name = ?)",
  ).run(name, name);
}

function taskIdByLocalId(db: Db, localId: string): number {
  const row = db.prepare("SELECT id FROM tasks WHERE local_id = ? LIMIT 1").get(localId) as
    | { id: number }
    | undefined;
  if (!row) throw new Error(`taskIdByLocalId: not found: ${localId}`);
  return row.id;
}

function insertEdge(db: Db, from: string, to: string): void {
  // v5: task_edges holds INTEGER FKs (from_task_id, to_task_id).
  // Translate the test fixture's operator-facing local_ids. Both
  // endpoints MUST exist; the "non-existent task" assertion lives in
  // the FK / SDK tests above and exercises the contract directly
  // rather than through this helper.
  const toId = taskIdByLocalId(db, to);
  const fromId = from === to ? toId : taskIdByLocalId(db, from);
  db.prepare(
    `INSERT INTO task_edges (from_task_id, to_task_id, created_at) VALUES (?, ?, datetime('now'))`,
  ).run(fromId, toId);
}

function insertNote(db: Db, taskLocalId: string, author: string, content: string): void {
  const taskId = taskIdByLocalId(db, taskLocalId);
  db.prepare(
    `INSERT INTO task_notes (task_id, author, content, created_at)
     VALUES (?, ?, ?, datetime('now'))`,
  ).run(taskId, author, content);
}
