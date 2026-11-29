// Schema 15 / capture revision 10 (sync v3, slice 4, unit M1): the typed-record
// and action-receipt tables, `action_context` on op_ctx and ops, the v14 -> v15
// upgrade (and its rollback), and the WITHOUT ROWID capture contract of
// decision_sets / landing_receipts.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ActionContext } from "../src/action-context.js";
import { CAPTURE_VERSION } from "../src/capture.js";
import {
  CURRENT_SCHEMA_VERSION,
  type Db,
  EXPECTED_TABLES,
  MACHINE_LOCAL_ENTITIES,
  MACHINE_LOCAL_TABLES,
  openDb,
  PORTABLE_TABLES,
  SYNCED_ENTITIES,
} from "../src/db.js";
import { nextHlc } from "../src/hlc.js";
import { listLogs } from "../src/logs.js";
import { withCaptureSuppressed, withOpContext } from "../src/op-context.js";
import { addTask } from "../src/tasks/edit.js";
import { ensureWorkstream } from "../src/workstream.js";
import { rmFixtureDir } from "./_fs.js";

let dir: string;
let path: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-schema-v15-"));
  path = join(dir, "mu.db");
  db = openDb({ path });
});

afterEach(() => {
  try {
    db.close();
  } catch {}
  rmFixtureDir(dir);
});

const colNames = (d: Database.Database, table: string): string[] =>
  (d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

const CTX: ActionContext = {
  actionId: "0b1e3c1a-7f00-4a00-8000-00000000000a",
  initiator: "mural:install-1",
  onBehalfOf: "user:u42",
  origin: { kind: "task", task: "demo/goal" },
};

/** A v14 file as this build's predecessor left it: no typed tables, no
 *  action_context column, capture revision 9. */
function makeV14(p: string): void {
  openDb({ path: p }).close();
  const raw = new Database(p);
  try {
    const triggers = raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_cap\\_%' ESCAPE '\\'",
      )
      .all() as { name: string }[];
    for (const t of triggers) raw.exec(`DROP TRIGGER "${t.name}"`);
    raw.exec(`
      DROP TABLE decision_sets;
      DROP TABLE landing_receipts;
      DROP TABLE action_receipts;
      ALTER TABLE ops DROP COLUMN action_context;
      ALTER TABLE op_ctx DROP COLUMN action_context;
      UPDATE schema_version SET version = 14, capture_version = 9;
      INSERT INTO ops (hlc, machine_id, group_id, entity, key, op, payload, created_at)
        VALUES ('000000000000001.000000.m', 'm', 'g', 'message', 'demo', 'put', 'hi', 'now');
    `);
  } finally {
    raw.close();
  }
}

describe("schema 15 shape", () => {
  it("stamps schema 15, capture 10, user_version 2 on a fresh DB", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(15);
    expect(CAPTURE_VERSION).toBe(10);
    expect(db.prepare("SELECT version, capture_version FROM schema_version").get()).toEqual({
      version: 15,
      capture_version: 10,
    });
    expect(db.pragma("user_version", { simple: true })).toBe(2);
  });

  it("adds the three tables, classified, and action_context on op_ctx and ops", () => {
    for (const t of ["action_receipts", "decision_sets", "landing_receipts"]) {
      expect(EXPECTED_TABLES).toContain(t);
    }
    expect(PORTABLE_TABLES).toContain("decision_sets");
    expect(PORTABLE_TABLES).toContain("landing_receipts");
    expect(MACHINE_LOCAL_TABLES).toContain("action_receipts");
    expect(SYNCED_ENTITIES).toContain("decision");
    expect(SYNCED_ENTITIES).toContain("landing");
    expect(MACHINE_LOCAL_ENTITIES).toContain("delegate-state");
    expect(colNames(db, "op_ctx")).toContain("action_context");
    expect(colNames(db, "ops")).toContain("action_context");
    expect(colNames(db, "action_receipts")).toEqual([
      "action_id",
      "verb",
      "target_key",
      "request_sha",
      "action_context",
      "state",
      "result_json",
      "error_code",
      "created_at",
      "updated_at",
      "spawn_phase",
      "agent_key",
      "agent_id",
      "pane_id",
      "pane_identity",
      "msg_id",
      "transport",
      "spawn_evidence_json",
    ]);
    // No foreign keys on any of the three.
    for (const t of ["action_receipts", "decision_sets", "landing_receipts"]) {
      expect(db.prepare(`PRAGMA foreign_key_list(${t})`).all()).toEqual([]);
    }
    // The two typed tables are WITHOUT ROWID.
    for (const t of ["decision_sets", "landing_receipts"]) {
      const sql = (
        db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(t) as { sql: string }
      ).sql;
      expect(sql).toMatch(/WITHOUT ROWID/);
    }
    const idx = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(idx).toContain("idx_decision_sets_scope");
    expect(idx).toContain("idx_landing_receipts_completion");
  });

  it("action_receipts constrains verb, state and phase", () => {
    const ins = (verb: string, state: string, phase: string | null) =>
      db
        .prepare(
          `INSERT INTO action_receipts (action_id, verb, target_key, request_sha, action_context,
             state, created_at, updated_at, spawn_phase)
           VALUES (lower(hex(randomblob(8))), ?, 'demo/t', 'sha', 'null', ?, 'now', 'now', ?)`,
        )
        .run(verb, state, phase);
    expect(() => ins("agent.spawn", "pending", "reserved")).not.toThrow();
    expect(() => ins("task.note", "done", null)).not.toThrow();
    expect(() => ins("delegate.register", "unknown", null)).not.toThrow();
    expect(() => ins("task.close", "done", null)).toThrow(/CHECK/);
    expect(() => ins("task.note", "sent", null)).toThrow(/CHECK/);
    expect(() => ins("agent.spawn", "pending", "launched")).toThrow(/CHECK/);
  });
});

describe("v14 -> v15 upgrade", () => {
  it("adds the tables and columns in place; legacy ops keep SQL NULL context", () => {
    db.close();
    makeV14(path);
    db = openDb({ path });
    expect(db.prepare("SELECT version, capture_version FROM schema_version").get()).toEqual({
      version: 15,
      capture_version: 10,
    });
    expect(colNames(db, "ops")).toContain("action_context");
    expect(colNames(db, "op_ctx")).toContain("action_context");
    expect(db.prepare("SELECT action_context FROM ops WHERE entity = 'message'").get()).toEqual({
      action_context: null,
    });
    addTask(db, { workstream: "demo", localId: "t1", title: "t" });
    const fresh = db
      .prepare("SELECT action_context FROM ops WHERE entity = 'task' ORDER BY seq DESC LIMIT 1")
      .get() as { action_context: string | null };
    // New local ops carry explicit JSON: 'null' = no context, not legacy absence.
    expect(fresh.action_context).toBe("null");
  });

  it("a failure mid-upgrade leaves the file at 14 with nothing added", () => {
    db.close();
    makeV14(path);
    // A view squatting on the index's table name makes the DDL fail inside the transaction.
    const raw = new Database(path);
    raw.exec("CREATE VIEW landing_receipts AS SELECT 1 AS unit_key");
    raw.close();
    expect(() => openDb({ path })).toThrow();
    const after = new Database(path, { readonly: true });
    try {
      expect(after.prepare("SELECT version, capture_version FROM schema_version").get()).toEqual({
        version: 14,
        capture_version: 9,
      });
      expect(colNames(after, "ops")).not.toContain("action_context");
      expect(
        after.prepare("SELECT name FROM sqlite_master WHERE name = 'decision_sets'").get(),
      ).toBeUndefined();
    } finally {
      after.close();
    }
  });
});

describe("action context capture", () => {
  it("stamps canonical JSON onto ops, inherits into nested scopes, and suppression clears it", () => {
    addTask(db, { workstream: "demo", localId: "t0", title: "t" });
    withOpContext(db, { intent: "task.add", actionContext: CTX }, () => {
      addTask(db, { workstream: "demo", localId: "t1", title: "t" });
      withOpContext(db, { intent: "task.update", group: "new" }, () => {
        db.prepare("UPDATE tasks SET title = 'u' WHERE local_id = 't1'").run();
      });
    });
    const rows = db
      .prepare("SELECT key, action_context FROM ops WHERE entity = 'task' ORDER BY seq")
      .all() as { key: string; action_context: string }[];
    expect(rows[0]?.action_context).toBe("null");
    const tagged = rows.slice(1);
    expect(tagged.length).toBeGreaterThanOrEqual(2);
    for (const r of tagged) {
      expect(r.action_context).toBe(
        '{"actionId":"0b1e3c1a-7f00-4a00-8000-00000000000a","initiator":"mural:install-1","onBehalfOf":"user:u42","origin":{"kind":"task","task":"demo/goal"}}',
      );
    }
    // At rest the row holds no context.
    expect(db.prepare("SELECT action_context FROM op_ctx").get()).toEqual({ action_context: null });

    withOpContext(db, { actionContext: CTX }, () => {
      withCaptureSuppressed(db, () => {
        expect(db.prepare("SELECT action_context FROM op_ctx").get()).toEqual({
          action_context: null,
        });
      });
      withOpContext(db, { actionContext: null }, () => {
        expect(db.prepare("SELECT action_context FROM op_ctx").get()).toEqual({
          action_context: null,
        });
      });
      expect(
        (db.prepare("SELECT action_context FROM op_ctx").get() as { action_context: string })
          .action_context,
      ).toContain("0b1e3c1a");
    });
  });

  it("LogRow exposes actionContext, hlc and machineId", () => {
    ensureWorkstream(db, "demo");
    withOpContext(db, { intent: "task.add", actionContext: CTX }, () =>
      addTask(db, { workstream: "demo", localId: "t1", title: "t" }),
    );
    const mid = (
      db.prepare("SELECT machine_id FROM machine_identity").get() as { machine_id: string }
    ).machine_id;
    const rows = listLogs(db, { workstream: "demo" });
    const task = rows.find((r) => r.kind === "task");
    expect(task?.actionContext).toEqual(CTX);
    expect(task?.machineId).toBe(mid);
    expect(task?.hlc).toMatch(/^\d{15}\.\d{6}\./);
    const ws = rows.find((r) => r.kind === "workstream");
    expect(ws?.actionContext).toBeNull();
  });
});

describe("typed records: WITHOUT ROWID capture", () => {
  const body = (setId: string) =>
    JSON.stringify({ setId, parents: [], candidates: ["task:demo/a"], rationale: "r" });

  /** The typed writer: reserve an HLC, then insert under the reserved intent. */
  const record = (goal: string, id: string, payload: string, intent = "decision.record") =>
    withOpContext(db, { intent, actor: "w" }, () => {
      const hlc = nextHlc(db);
      db.prepare(
        "INSERT INTO decision_sets (goal_key, decision_id, hlc, body_json) VALUES (?, ?, ?, ?)",
      ).run(goal, id, hlc, payload);
      return hlc;
    });

  it("one insert emits exactly one decision put at the reserved HLC, body as JSON", () => {
    const before = (db.prepare("SELECT COUNT(*) AS n FROM ops").get() as { n: number }).n;
    const hlc = record("demo/goal", "a".repeat(64), body("s1"));
    const ops = db.prepare("SELECT * FROM ops WHERE seq > ?").all(before) as Record<
      string,
      unknown
    >[];
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      hlc,
      entity: "decision",
      key: `demo/goal#${"a".repeat(64)}`,
      op: "put",
      intent: "decision.record",
      actor: "w",
      action_context: "null",
    });
    expect(JSON.parse(String(ops[0]?.payload))).toEqual(JSON.parse(body("s1")));
    // The clock ticked once (the writer's nextHlc), not twice.
    const next = nextHlc(db);
    expect(next > hlc).toBe(true);
  });

  it("landing_receipts emits a landing put", () => {
    const hlc = withOpContext(db, { intent: "landing.record" }, () => {
      const h = nextHlc(db);
      db.prepare(
        "INSERT INTO landing_receipts (unit_key, receipt_id, hlc, body_json) VALUES (?, ?, ?, ?)",
      ).run("demo/unit", "b".repeat(64), h, '{"mode":"ancestor"}');
      return h;
    });
    expect(db.prepare("SELECT entity, key, op, payload FROM ops WHERE hlc = ?").get(hlc)).toEqual({
      entity: "landing",
      key: `demo/unit#${"b".repeat(64)}`,
      op: "put",
      payload: '{"mode":"ancestor"}',
    });
  });

  it("refuses a mismatched intent or an unreserved HLC, writing nothing", () => {
    expect(() => record("demo/goal", "c".repeat(64), body("s1"), "task.note")).toThrow(/intent/);
    expect(() =>
      withOpContext(db, { intent: "decision.record" }, () =>
        db
          .prepare(
            "INSERT INTO decision_sets (goal_key, decision_id, hlc, body_json) VALUES (?, ?, ?, ?)",
          )
          .run("demo/goal", "c".repeat(64), "000000000000001.000000.x", body("s1")),
      ),
    ).toThrow(/HLC/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM decision_sets").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM ops WHERE entity = 'decision'").get()).toEqual({
      n: 0,
    });
  });

  it("rejects a non-object body", () => {
    expect(() => record("demo/goal", "d".repeat(64), "[1]")).toThrow(/CHECK/);
  });

  it("refuses replacement collisions, updates, and unsuppressed deletes", () => {
    const hlc = record("demo/goal", "e".repeat(64), body("s1"));
    expect(() =>
      withOpContext(db, { intent: "decision.record" }, () =>
        db
          .prepare(
            "INSERT OR REPLACE INTO decision_sets (goal_key, decision_id, hlc, body_json) VALUES (?, ?, ?, ?)",
          )
          .run("demo/goal", "e".repeat(64), hlc, body("s2")),
      ),
    ).toThrow(/already exists/);
    expect(() => db.prepare("UPDATE decision_sets SET body_json = '{}'").run()).toThrow(/mu:/);
    expect(() => db.prepare("UPDATE decision_sets SET hlc = 'x'").run()).toThrow(/mu:/);
    expect(() => db.prepare("DELETE FROM decision_sets").run()).toThrow(/mu:/);
    // Same content at a new occurrence is a second witness, not a collision.
    expect(() => record("demo/goal", "e".repeat(64), body("s1"))).not.toThrow();
    withCaptureSuppressed(db, () => db.prepare("DELETE FROM decision_sets").run());
    expect(db.prepare("SELECT COUNT(*) AS n FROM decision_sets").get()).toEqual({ n: 0 });
  });

  it("apply-style inserts under suppression emit no op", () => {
    withCaptureSuppressed(db, () =>
      db
        .prepare(
          "INSERT INTO decision_sets (goal_key, decision_id, hlc, body_json) VALUES (?, ?, ?, ?)",
        )
        .run("demo/goal", "f".repeat(64), "000000000000009.000000.peer", body("s1")),
    );
    expect(db.prepare("SELECT COUNT(*) AS n FROM ops WHERE entity = 'decision'").get()).toEqual({
      n: 0,
    });
  });
});
