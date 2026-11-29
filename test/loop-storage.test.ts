// Schema 13 (v_loop_storage): the loop's storage.
//
//   1. A real populated v13 DB (test/fixtures/v13-populated.db.gz), converted
//      as the state import converts its copy (test/_v13.ts), then stripped of
//      later additions, is completed in ONE transaction: columns, tables,
//      capture triggers and both stamps together; a failure or a newer stamp
//      leaves the file as it was. Older (v12) files are refused.
//   2. tasks.kind / tasks.wave are portable: captured, folded per field,
//      applied in any arrival order, rebuilt, drift-checked; v1 lines cannot
//      carry them; an unknown kind never wedges ingest.
//   3. The four tables and agents.spawner/host/collected_head are machine-local.
//
// The fixture is a vacuumed copy of a DB first written by the schema-12 build
// (ed5038a) through the real CLI and opened once by this build: 2 workstreams,
// 4 tasks (one claimed and one closed-able), an edge, a note, an agent, a
// worktree row, a task_auto row, 11 ops, schema 13, the current capture
// revision.

import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getAgent, insertAgent } from "../src/agents.js";
import type { Op } from "../src/apply.js";
import { CAPTURE_VERSION, captureTriggersCurrent } from "../src/capture.js";
import {
  getCarrierJobByName,
  listCarrierJobs,
  listCarrierJobsByName,
  reserveCarrierJob,
} from "../src/carrier-jobs.js";
import {
  CURRENT_SCHEMA_VERSION,
  type Db,
  DELEGATE_CALL_STATES,
  EXPECTED_TABLES,
  MACHINE_LOCAL_TABLES,
  openDb,
  PORTABLE_TABLES,
  SchemaTooNewError,
  SchemaTooOldError,
  TASK_KINDS,
  upgradeSchema,
} from "../src/db.js";
import { checkDrift } from "../src/drift.js";
import { foldTask, type LogOp } from "../src/fold.js";
import { formatHlc } from "../src/hlc.js";
import { withCaptureSuppressed } from "../src/op-context.js";
import { rebuildInto } from "../src/rebuild.js";
import {
  applyIncomingOp,
  decodeLine,
  encodeSegmentLine,
  SEGMENT_FORMAT_VERSION,
} from "../src/segments.js";
import { addTask } from "../src/tasks/edit.js";
import { getTask, listTasks } from "../src/tasks.js";
import {
  beginWait,
  endWait,
  readWaitRegistration,
  registerOwnedWait,
} from "../src/wait-registration.js";
import { ensureWorkstream } from "../src/workstream.js";
import { rmFixtureDir } from "./_fs.js";
import { convertV13 } from "./_v13.js";

const NEW_TABLES = [
  "agent_settles",
  "carrier_jobs",
  "delegate_calls",
  "hook_acks",
  "hook_turns",
  "host_channels",
  "host_profiles",
  "human_needs",
  "keep_driving",
  "remote_recovery",
  "spawn_receipts",
  "wait_action_receipts",
  "wait_cursors",
  "wait_registrations",
  "wait_resumes",
] as const;

let dir: string;
let n = 0;
let open: Db[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-loop-storage-"));
  writeFileSync(
    join(dir, "base.db"),
    gunzipSync(readFileSync(join(__dirname, "fixtures", "v13-populated.db.gz"))),
  );
  // A mu 4 file reaches this build only through the state import, which
  // converts its copy (src/state-import.ts); the tests below start there.
  convertV13(join(dir, "base.db"));
  // A current file that lacks later additions, as an earlier schema-13 build left it:
  // tasks.wave, agents.collected_head, delegate_calls, and an older capture stamp.
  copyFileSync(join(dir, "base.db"), join(dir, "stale.db"));
  raw(join(dir, "stale.db"), (r) => {
    r.pragma("legacy_alter_table = ON"); // DROP COLUMN otherwise re-parses every trigger (~2s)
    // A column a trigger names cannot be dropped; the older capture stamp makes open reinstall them.
    for (const t of r.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as {
      name: string;
    }[])
      r.exec(`DROP TRIGGER "${t.name}"`);
    r.exec("ALTER TABLE tasks DROP COLUMN wave");
    r.exec("ALTER TABLE agents DROP COLUMN collected_head");
    r.exec("DROP TABLE delegate_calls");
    // ...and the lease transport: host_profiles.transport/stop and carrier_jobs.
    // The fixture's host_profiles is older still (repo NOT NULL: dropped on open); give it the
    // nullable-repo shape of the build before transport/stop, so the upgrade ADDs the columns.
    r.exec("DROP TABLE host_profiles");
    r.exec(
      "CREATE TABLE host_profiles (name TEXT PRIMARY KEY, shell TEXT NOT NULL, exec TEXT NOT NULL, fetch TEXT NOT NULL, repo TEXT, max_sessions INTEGER CHECK (max_sessions > 0))",
    );
    r.exec("INSERT INTO host_profiles (name, shell, exec, fetch) VALUES ('old', 's', 'e', 'f')");
    r.exec("DROP TABLE IF EXISTS carrier_jobs");
    r.exec("UPDATE schema_version SET capture_version = 3");
  });
});
afterAll(() => rmFixtureDir(dir));
afterEach(() => {
  for (const d of open) {
    try {
      d.close();
    } catch {}
  }
  open = [];
});

/** A private copy of the populated v13 DB. */
function baseCopy(): string {
  const p = join(dir, `copy-${++n}.db`);
  copyFileSync(join(dir, "base.db"), p);
  return p;
}
/** The final carrier_jobs shape: a reservation per (workstream, name). */
const CARRIER_JOBS_COLUMNS = [
  "id",
  "token",
  "workstream",
  "name",
  "ordinal",
  "host",
  "host_stop",
  "launch",
  "creator_pid",
  "creator_start",
  "agent_id",
  "pane_id",
  "job",
  "reason",
  "created_at",
  "recorded_at",
  "tree_path",
  "tree_agent_id",
  "workstream_id",
  // Plugins spec D5 (P6c).
  "kind",
  "plugin",
  "instance",
  "host_id",
  "tree_base",
  "collect_repo",
  "final_owed",
  "stop_gen",
  "collect_next_at",
  "first_msg_id",
  "first_inc",
  // P6d.
  "collect_delay_ms",
  // Placement spec §10.
  "wire_state",
  "wire_rev",
  "view_server",
];

/** A current v13 copy whose carrier_jobs has the pre-reservation shape, with three handles. */
function oldCarrierJobsCopy(): string {
  const p = baseCopy();
  track(openDb({ path: p })).close();
  open.pop();
  raw(p, (r) => {
    r.exec("DROP TABLE carrier_jobs");
    r.exec(
      "CREATE TABLE carrier_jobs (agent_id INTEGER PRIMARY KEY, workstream TEXT, name TEXT, host TEXT, job TEXT NOT NULL, host_stop TEXT NOT NULL, recorded_at TEXT)",
    );
    r.exec(`INSERT INTO carrier_jobs VALUES
      (5, 'd', 'w', 'h', 'new-job', 'stop {job}', 'r5'),
      (3, 'd', 'w', 'h', 'old-job', 'stop {job}', 'r3'),
      (7, 'd', 'v', 'h2', 'v-job', 'other {job}', NULL)`);
  });
  return p;
}

/** A private copy of the populated v13 DB that still lacks later additions. */
function staleCopy(): string {
  const p = join(dir, `copy-${++n}.db`);
  copyFileSync(join(dir, "stale.db"), p);
  return p;
}
const track = (d: Db): Db => {
  open.push(d);
  return d;
};
const fresh = (): Db => track(openDb({ path: join(dir, `fresh-${++n}.db`) }));

function raw<T>(path: string, fn: (db: Database.Database) => T): T {
  const r = new Database(path);
  try {
    return fn(r);
  } finally {
    r.close();
  }
}
const stamps = (path: string) =>
  raw(
    path,
    (r) =>
      r.prepare("SELECT version, capture_version AS capture FROM schema_version").get() as {
        version: number;
        capture: number;
      },
  );
const columns = (path: string, table: string): string[] =>
  raw(path, (r) =>
    (r.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
const triggers = (path: string): Record<string, string> =>
  raw(path, (r) =>
    Object.fromEntries(
      (
        r
          .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
          .all() as { name: string; sql: string }[]
      ).map((t) => [t.name, t.sql]),
    ),
  );
const tables = (path: string): string[] =>
  raw(path, (r) =>
    (
      r
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((t) => t.name),
  );

/** A Db whose `exec` throws for SQL matching `when`; everything else passes through. */
function failingOn(db: Database.Database, when: (sql: string) => boolean, err = "disk full"): Db {
  return new Proxy(db, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (prop === "exec") {
        return (sql: string) => {
          if (when(sql)) throw new Error(err);
          return target.exec(sql);
        };
      }
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as unknown as Db;
}

// ─── 1. The upgrade ───────────────────────────────────────────────────

describe("a populated DB is completed in place", () => {
  it("the fixture captures kind and wave under the new triggers", () => {
    const p = baseCopy();
    const db = track(openDb({ path: p }));
    const before = (db.prepare("SELECT MAX(seq) AS s FROM ops").get() as { s: number }).s;
    db.prepare("UPDATE tasks SET kind = 'delegate', wave = 'r1' WHERE local_id = 't1'").run();
    const rows = db.prepare("SELECT entity, payload FROM ops WHERE seq > ?").all(before);
    expect(rows).toEqual([{ entity: "task", payload: '{"kind":"delegate","wave":"r1"}' }]);
    expect(checkDrift(db).clean).toBe(true);
  });

  it("a second open does no DDL and takes no write lock", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    const cookie = raw(p, (r) => r.pragma("schema_version", { simple: true }));
    const holder = new Database(p);
    holder.exec("BEGIN IMMEDIATE"); // would make a writing open wait 5 s
    try {
      const started = Date.now();
      track(openDb({ path: p })).close();
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    expect(raw(p, (r) => r.pragma("schema_version", { simple: true }))).toBe(cookie);
  });

  it("a stale file gets its missing columns, table and capture stamp, rows intact", () => {
    const p = staleCopy();
    expect(columns(p, "tasks")).not.toContain("wave");
    expect(tables(p)).not.toContain("delegate_calls");
    const db = track(openDb({ path: p }));
    expect(columns(p, "tasks").filter((c) => c === "kind")).toHaveLength(1);
    expect(columns(p, "tasks")).toContain("wave");
    expect(columns(p, "agents")).toContain("collected_head");
    expect(columns(p, "host_profiles")).toEqual(
      expect.arrayContaining(["transport", "stop", "attach", "capabilities"]),
    );
    expect(columns(p, "carrier_jobs")).toEqual(CARRIER_JOBS_COLUMNS);
    expect(tables(p)).toEqual([...EXPECTED_TABLES].sort());
    expect(stamps(p)).toEqual({ version: CURRENT_SCHEMA_VERSION, capture: CAPTURE_VERSION });
    expect(captureTriggersCurrent(db)).toBe(true);
    expect(getTask(db, "t1", "alpha")).toMatchObject({ kind: "work", wave: null });
    expect(listTasks(db)).toHaveLength(4);
    expect(checkDrift(db).clean).toBe(true);
  });

  it("an otherwise-current file missing only task_auto.enabled is repaired, ledger intact", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    const snap = () =>
      raw(p, (r) => ({
        auto: r.prepare("SELECT * FROM task_auto ORDER BY task_id").all(),
        stamps: stamps(p),
        schema: r.pragma("schema_version", { simple: true }),
      }));
    raw(p, (r) => {
      r.exec(
        "UPDATE task_auto SET runs = 1, last_spawn = 'auto:receipt', cli = 'pi-x', worktree = 1, max_runs = 4",
      );
    });
    const before = snap();
    expect((before.auto as object[]).length).toBeGreaterThan(0);
    raw(p, (r) => r.exec("ALTER TABLE task_auto DROP COLUMN enabled"));
    expect(columns(p, "task_auto")).not.toContain("enabled");
    track(openDb({ path: p })).close();
    expect(columns(p, "task_auto")).toContain("enabled");
    const after = snap();
    expect(after.stamps).toEqual(before.stamps);
    expect(after.auto).toEqual(
      (before.auto as { enabled: number }[]).map((r) => ({ ...r, enabled: 1 })),
    );
    // A second open is idempotent.
    track(openDb({ path: p })).close();
    expect(snap().auto).toEqual(after.auto);
  });

  it("an already-current file without spawn_receipts gets the table, rows intact (no version bump)", () => {
    const p = baseCopy();
    const first = track(openDb({ path: p }));
    first.close();
    raw(p, (r) => r.exec("DROP TABLE spawn_receipts"));
    const db = track(openDb({ path: p }));
    expect(stamps(p)).toEqual({ version: CURRENT_SCHEMA_VERSION, capture: CAPTURE_VERSION });
    expect(db.prepare("SELECT COUNT(*) AS c FROM spawn_receipts").get()).toEqual({ c: 0 });
    expect(getAgent(db, "w1", "alpha")).toBeDefined();
    expect(getTask(db, "t1", "alpha")).toBeDefined();
  });

  it("the populated fixture, which predates keep_driving, gains it at the import's v13 upgrade, rows intact", () => {
    const p = join(dir, `fixture-${++n}.db`);
    writeFileSync(p, gunzipSync(readFileSync(join(__dirname, "fixtures", "v13-populated.db.gz"))));
    const before = raw(p, (r) =>
      r
        .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'keep_driving'")
        .get(),
    );
    expect(before).toBeUndefined();
    const db = track(openDb({ path: convertV13(p) }));
    expect(stamps(p)).toEqual({ version: CURRENT_SCHEMA_VERSION, capture: CAPTURE_VERSION });
    expect(columns(p, "keep_driving")).toEqual([
      "session_id",
      "empty_blocks",
      "close_nudged",
      "updated_at",
    ]);
    expect(db.prepare("SELECT COUNT(*) AS c FROM keep_driving").get()).toEqual({ c: 0 });
    expect(getAgent(db, "w1", "alpha")).toBeDefined();
    expect(getTask(db, "t1", "alpha")).toBeDefined();
  });

  it("an already-current file without remote_recovery gets the table, no version bump, no foreign key", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    raw(p, (r) => r.exec("DROP TABLE remote_recovery"));
    const db = track(openDb({ path: p }));
    expect(stamps(p)).toEqual({ version: CURRENT_SCHEMA_VERSION, capture: CAPTURE_VERSION });
    expect(columns(p, "remote_recovery")).toContain("aside");
    expect(db.prepare("PRAGMA foreign_key_list(remote_recovery)").all()).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS c FROM remote_recovery").get()).toEqual({ c: 0 });
    expect(getAgent(db, "w1", "alpha")).toBeDefined();
  });

  it("an already-current file without human_needs gets the table, no version bump, rows cascade", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    raw(p, (r) => r.exec("DROP TABLE human_needs"));
    const db = track(openDb({ path: p }));
    expect(stamps(p)).toEqual({ version: CURRENT_SCHEMA_VERSION, capture: CAPTURE_VERSION });
    expect(columns(p, "human_needs")).toEqual(["task_id", "caller"]);
    const tid = (db.prepare("SELECT id FROM tasks LIMIT 1").get() as { id: number }).id;
    db.prepare("INSERT INTO human_needs (task_id, caller) VALUES (?, 'a/o')").run(tid);
    expect(() =>
      db.prepare("INSERT INTO human_needs (task_id, caller) VALUES (999999, 'a/o')").run(),
    ).toThrow(/FOREIGN KEY/i);
    db.prepare("DELETE FROM tasks WHERE id = ?").run(tid);
    expect(db.prepare("SELECT COUNT(*) AS c FROM human_needs").get()).toEqual({ c: 0 });
  });

  it("a current file whose wait_registrations predates baselines_json gains the column, rows intact, no version bump", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    raw(p, (r) => {
      r.exec("DROP TABLE wait_registrations");
      r.exec(
        "CREATE TABLE wait_registrations (caller TEXT PRIMARY KEY, refs_json TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('armed', 'waiting')), generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0), updated_at TEXT NOT NULL)",
      );
      r.exec(
        `INSERT INTO wait_registrations VALUES ('c', '[{"kind":"agent","workstream":"alpha","id":"w1"}]', 'armed', 3, 'n')`,
      );
    });
    const db = track(openDb({ path: p }));
    expect(stamps(p)).toEqual({ version: CURRENT_SCHEMA_VERSION, capture: CAPTURE_VERSION });
    expect(columns(p, "wait_registrations")).toContain("baselines_json");
    expect(
      db.prepare("SELECT caller, generation, baselines_json FROM wait_registrations").all(),
    ).toEqual([{ caller: "c", generation: 3, baselines_json: "{}" }]);
    // A baseline registers on the repaired table.
    registerOwnedWait(db, "c", [
      {
        kind: "agent",
        workstream: "alpha",
        id: "w1",
        baseline: { afterRuns: 2, incarnation: "i" },
      },
    ]);
    expect(readWaitRegistration(db, "c")?.baselines).toEqual({
      "agent:alpha/w1": { afterRuns: 2, incarnation: "i" },
    });
  });

  it("an already-current file without wait_registrations gets the table, wait_cursors rows intact (no version bump)", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    raw(p, (r) => {
      r.exec("INSERT INTO wait_cursors (caller, ref, incarnation, runs) VALUES ('c','r','i',2)");
      r.exec("DROP TABLE wait_registrations");
    });
    const db = track(openDb({ path: p }));
    expect(stamps(p)).toEqual({ version: CURRENT_SCHEMA_VERSION, capture: CAPTURE_VERSION });
    expect(columns(p, "wait_registrations")).toEqual([
      "caller",
      "refs_json",
      "state",
      "generation",
      "updated_at",
      "baselines_json",
    ]);
    expect(db.prepare("SELECT COUNT(*) AS c FROM wait_registrations").get()).toEqual({ c: 0 });
    expect(db.prepare("SELECT caller, ref, runs FROM wait_cursors").all()).toEqual([
      { caller: "c", ref: "r", runs: 2 },
    ]);
    expect(getAgent(db, "w1", "alpha")).toBeDefined();
    expect(getTask(db, "t1", "alpha")).toBeDefined();
    // The repaired table works, and a second open does no DDL.
    registerOwnedWait(db, "c", [{ kind: "task", workstream: "alpha", id: "t1" }]);
    db.close();
    const cookie = raw(p, (r) => r.pragma("schema_version", { simple: true }));
    track(openDb({ path: p })).close();
    expect(raw(p, (r) => r.pragma("schema_version", { simple: true }))).toBe(cookie);
    expect(raw(p, (r) => r.prepare("SELECT COUNT(*) AS c FROM wait_registrations").get())).toEqual({
      c: 1,
    });
  });

  it("an already-current file without host_channels gets the table, host_profiles rows intact (no version bump)", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    raw(p, (r) => {
      r.exec(
        "INSERT INTO host_profiles (name, shell, exec, fetch, repo) VALUES ('h','s','e','f','r')",
      );
      r.exec("DROP TABLE host_channels");
    });
    const db = track(openDb({ path: p }));
    expect(stamps(p)).toEqual({ version: CURRENT_SCHEMA_VERSION, capture: CAPTURE_VERSION });
    expect(db.prepare("SELECT COUNT(*) AS c FROM host_channels").get()).toEqual({ c: 0 });
    expect(db.prepare("SELECT name FROM host_profiles").all()).toEqual([{ name: "h" }]);
    expect(getAgent(db, "w1", "alpha")).toBeDefined();
  });

  it("still refuses v11 untouched, and a newer schema or capture stamp untouched", () => {
    const old = join(dir, `old-${++n}.db`);
    raw(old, (r) =>
      r.exec(
        "CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL); INSERT INTO schema_version VALUES (1, 11);",
      ),
    );
    const oldBytes = readFileSync(old);
    expect(() => openDb({ path: old })).toThrow(SchemaTooOldError);
    expect(readFileSync(old).equals(oldBytes)).toBe(true);

    for (const [col, value] of [
      ["version", CURRENT_SCHEMA_VERSION + 1],
      ["capture_version", CAPTURE_VERSION + 1],
    ] as const) {
      const p = baseCopy();
      raw(p, (r) => r.prepare(`UPDATE schema_version SET ${col} = ?`).run(value));
      const bytes = readFileSync(p);
      expect(() => openDb({ path: p })).toThrow(SchemaTooNewError);
      expect(readFileSync(p).equals(bytes)).toBe(true);
    }
  });

  it("a stamp raised by a newer mu between the unlocked read and the lock is respected: nothing changes", () => {
    for (const [col, value] of [
      ["version", CURRENT_SCHEMA_VERSION + 1],
      ["capture_version", CAPTURE_VERSION + 1],
    ] as const) {
      const p = staleCopy();
      const mine = new Database(p);
      mine.pragma("busy_timeout = 5000");
      const racing = new Proxy(mine, {
        get(target, prop) {
          const v = Reflect.get(target, prop, target) as unknown;
          if (prop === "exec") {
            return (sql: string) => {
              // A newer mu stamps the file just before this build takes the lock.
              if (sql === "BEGIN IMMEDIATE")
                raw(p, (r) => r.prepare(`UPDATE schema_version SET ${col} = ?`).run(value));
              return target.exec(sql);
            };
          }
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      }) as unknown as Db;
      expect(() => upgradeSchema(racing)).toThrow(SchemaTooNewError);
      expect(mine.inTransaction).toBe(false);
      mine.close();
      expect(columns(p, "tasks")).not.toContain("wave");
      expect(tables(p)).not.toContain("delegate_calls");
      expect(triggers(p)).toEqual(triggers(join(dir, "stale.db")));
    }
  });

  it("a failure while installing the triggers rolls back columns, tables, triggers and stamps together", () => {
    const p = staleCopy();
    const oldTriggers = triggers(p);
    const mine = new Database(p);
    mine.pragma("busy_timeout = 0");
    const db = failingOn(mine, (sql) => sql.startsWith("CREATE TRIGGER _cap_tasks_upd"));
    expect(() => upgradeSchema(db)).toThrow("disk full");
    expect(mine.inTransaction).toBe(false);
    mine.close();

    expect(stamps(p)).toEqual({ version: 14, capture: 3 }); // old stamps (a converted v13 is 14)...
    expect(columns(p, "tasks")).not.toContain("wave"); // ...old columns...
    expect(columns(p, "agents")).not.toContain("collected_head");
    expect(tables(p)).not.toContain("delegate_calls");
    expect(triggers(p)).toEqual(oldTriggers); // ...and the old triggers, together.
    // No lock is left behind, and the file still opens and upgrades afterwards.
    raw(p, (r) => {
      r.pragma("busy_timeout = 0");
      r.exec("UPDATE tasks SET title = 'still writable' WHERE local_id = 't1'");
    });
    track(openDb({ path: p }));
    expect(stamps(p)).toEqual({ version: CURRENT_SCHEMA_VERSION, capture: CAPTURE_VERSION });
  });

  it("a failure while adding a column also leaves no trace of the earlier DDL", () => {
    const p = staleCopy();
    const mine = new Database(p);
    const db = failingOn(mine, (sql) =>
      sql.startsWith("ALTER TABLE agents ADD COLUMN collected_head"),
    );
    expect(() => upgradeSchema(db)).toThrow("disk full");
    mine.close();
    expect(stamps(p)).toEqual({ version: 14, capture: 3 });
    expect(columns(p, "tasks")).not.toContain("wave");
    expect(columns(p, "agents")).not.toContain("collected_head");
    expect(tables(p)).not.toContain("delegate_calls");
  });

  it("a failure while adding host_profiles.transport leaves no carrier_jobs table and no column", () => {
    const p = staleCopy();
    const mine = new Database(p);
    const db = failingOn(mine, (sql) =>
      sql.startsWith("ALTER TABLE host_profiles ADD COLUMN transport"),
    );
    expect(() => upgradeSchema(db)).toThrow("disk full");
    mine.close();
    expect(stamps(p)).toEqual({ version: 14, capture: 3 });
    expect(columns(p, "host_profiles")).not.toContain("transport");
    expect(tables(p)).not.toContain("carrier_jobs");
  });

  it("a reservation-shaped carrier_jobs without tree_path/tree_agent_id/workstream_id, and agents without host_transport, gain them with rows intact", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    open.pop();
    raw(p, (r) => {
      r.exec(
        "INSERT INTO carrier_jobs (token, workstream, name, host, host_stop, launch, job, reason, created_at) VALUES ('t1', 'd', 'w', 'h', 'stop {job}', 'intent', 'j1', 'kept', 'c')",
      );
      r.exec("ALTER TABLE carrier_jobs DROP COLUMN tree_path");
      r.exec("ALTER TABLE carrier_jobs DROP COLUMN tree_agent_id");
      r.exec("ALTER TABLE carrier_jobs DROP COLUMN workstream_id");
      // Older files did not have recovery triggers that read the placement pin.
      r.exec(
        "DROP TRIGGER remote_recovery_agent_del_v2; DROP TRIGGER remote_recovery_workstream_del_v2",
      );
      r.exec("ALTER TABLE remote_recovery DROP COLUMN host_transport");
      r.exec("ALTER TABLE agents DROP COLUMN host_transport");
    });
    expect(columns(p, "carrier_jobs")).not.toContain("tree_path");
    expect(columns(p, "agents")).not.toContain("host_transport");
    const db = track(openDb({ path: p }));
    // Re-added columns land last: the set is the shape, not the order.
    expect([...columns(p, "carrier_jobs")].sort()).toEqual([...CARRIER_JOBS_COLUMNS].sort());
    expect(columns(p, "agents")).toContain("host_transport");
    expect(columns(p, "remote_recovery")).toContain("host_transport");
    expect(
      db
        .prepare(
          "SELECT token, job, reason, tree_path, tree_agent_id, workstream_id FROM carrier_jobs",
        )
        .all(),
    ).toEqual([
      {
        ...{ token: "t1", job: "j1", reason: "kept" },
        ...{ tree_path: null, tree_agent_id: null, workstream_id: null },
      },
    ]);
    expect(checkDrift(db).clean).toBe(true);
  });

  it("a current file without host_profiles.attach gains it with no version bump, rows intact; a second open runs no DDL", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    open.pop();
    raw(p, (r) => {
      r.exec(
        "INSERT INTO host_profiles (name, shell, exec, fetch, transport, stop) VALUES ('l', 's', 'e', 'f', 'lease', 'x rm {job}')",
      );
      r.exec("ALTER TABLE host_profiles DROP COLUMN attach");
    });
    expect(columns(p, "host_profiles")).not.toContain("attach");
    const before = stamps(p);
    track(openDb({ path: p })).close();
    expect(columns(p, "host_profiles")).toContain("attach");
    expect(stamps(p)).toEqual(before);
    expect(
      raw(p, (r) => r.prepare("SELECT name, transport, stop, attach FROM host_profiles").all()),
    ).toEqual([{ name: "l", transport: "lease", stop: "x rm {job}", attach: null }]);
    const cookie = raw(p, (r) => r.pragma("schema_version", { simple: true }));
    track(openDb({ path: p })).close();
    expect(raw(p, (r) => r.pragma("schema_version", { simple: true }))).toBe(cookie);
  });

  it("a current file without host_profiles.capabilities gains it with no version bump, rows intact (never probed)", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    open.pop();
    raw(p, (r) => {
      r.exec(
        "INSERT INTO host_profiles (name, shell, exec, fetch, repo) VALUES ('h', 's', 'e', 'f', '/r')",
      );
      r.exec("ALTER TABLE host_profiles DROP COLUMN capabilities");
    });
    expect(columns(p, "host_profiles")).not.toContain("capabilities");
    const before = stamps(p);
    track(openDb({ path: p })).close();
    expect(columns(p, "host_profiles")).toContain("capabilities");
    expect(stamps(p)).toEqual(before);
    expect(
      raw(p, (r) => r.prepare("SELECT name, repo, capabilities FROM host_profiles").all()),
    ).toEqual([{ name: "h", repo: "/r", capabilities: null }]);
    const cookie = raw(p, (r) => r.pragma("schema_version", { simple: true }));
    track(openDb({ path: p })).close();
    expect(raw(p, (r) => r.pragma("schema_version", { simple: true }))).toBe(cookie);
  });

  it("agents without channel gain it with rows intact, and a NULL channel stays derived", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    open.pop();
    raw(p, (r) => {
      r.exec("ALTER TABLE agents DROP COLUMN channel");
    });
    expect(columns(p, "agents")).not.toContain("channel");
    const before = raw(p, (r) => r.prepare("SELECT id, name, cli, pane_id FROM agents").all());
    const db = track(openDb({ path: p }));
    expect(columns(p, "agents")).toContain("channel");
    expect(db.prepare("SELECT id, name, cli, pane_id FROM agents").all()).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM agents WHERE channel IS NOT NULL").get()).toEqual({
      n: 0,
    });
    expect(checkDrift(db).clean).toBe(true);
  });

  it("agents without remote_key gain it with rows intact (spec D11, no version bump)", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    open.pop();
    raw(p, (r) => {
      r.exec("ALTER TABLE agents DROP COLUMN remote_key");
    });
    expect(columns(p, "agents")).not.toContain("remote_key");
    const before = raw(p, (r) => r.prepare("SELECT id, name, cli, pane_id FROM agents").all());
    const db = track(openDb({ path: p }));
    expect(columns(p, "agents")).toContain("remote_key");
    expect(db.prepare("SELECT id, name, cli, pane_id FROM agents").all()).toEqual(before);
    expect(checkDrift(db).clean).toBe(true);
  });

  it("a spawn_receipts whose CHECK predates the hooks transport is rebuilt losslessly, and takes hooks (spec D17)", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    open.pop();
    raw(p, (r) => {
      const sql = (
        r.prepare("SELECT sql FROM sqlite_master WHERE name = 'spawn_receipts'").get() as {
          sql: string;
        }
      ).sql;
      r.exec("DROP TABLE spawn_receipts");
      // The pre-hooks shape: today's DDL has no transport CHECK at all (plugins spec D5).
      r.exec(
        sql.replace("transport   TEXT,", "transport   TEXT CHECK (transport IN ('ctl', 'mux')),"),
      );
      r.exec(`INSERT INTO spawn_receipts
        (task_id, attempt_key, name, workstream, request_sha, msg_id, transport, runs, state, created_at, updated_at)
        VALUES (1, 'manual:t1', 'w', 'd', 'sha', 'm1', 'ctl', 7, 'sent', 'c', 'u')`);
    });
    const old = raw(p, (r) => r.prepare("SELECT * FROM spawn_receipts").all());
    expect(() => raw(p, (r) => r.exec("UPDATE spawn_receipts SET transport = 'hooks'"))).toThrow(
      /CHECK/,
    );
    const db = track(openDb({ path: p }));
    expect(tables(p)).not.toContain("spawn_receipts_pre_hooks");
    expect(db.prepare("SELECT * FROM spawn_receipts").all()).toEqual(old);
    db.prepare("UPDATE spawn_receipts SET transport = 'hooks'").run();
    expect(db.prepare("SELECT transport FROM spawn_receipts").get()).toEqual({
      transport: "hooks",
    });
    expect(stamps(p).version).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("a v14 spawn_receipts with the three-transport CHECK is rebuilt, and takes a plugin channel's name (plugins spec D5)", () => {
    const p = baseCopy();
    track(openDb({ path: p })).close();
    open.pop();
    raw(p, (r) => {
      const sql = (
        r.prepare("SELECT sql FROM sqlite_master WHERE name = 'spawn_receipts'").get() as {
          sql: string;
        }
      ).sql;
      r.exec("DROP TABLE spawn_receipts");
      r.exec(
        sql.replace(
          "transport   TEXT,",
          "transport   TEXT CHECK (transport IN ('ctl', 'hooks', 'mux')),",
        ),
      );
      r.exec(`INSERT INTO spawn_receipts
        (task_id, attempt_key, name, workstream, request_sha, msg_id, transport, runs, state, created_at, updated_at)
        VALUES (1, 'manual:t1', 'w', 'd', 'sha', 'm1', 'hooks', 2, 'sent', 'c', 'u')`);
    });
    const old = raw(p, (r) => r.prepare("SELECT * FROM spawn_receipts").all());
    const db = track(openDb({ path: p }));
    expect(tables(p)).not.toContain("spawn_receipts_pre_plugin");
    expect(db.prepare("SELECT * FROM spawn_receipts").all()).toEqual(old);
    db.prepare("UPDATE spawn_receipts SET transport = 'cloud'").run();
    expect(db.prepare("SELECT transport FROM spawn_receipts").get()).toEqual({
      transport: "cloud",
    });
  });

  it("an old-shaped carrier_jobs (one row per incarnation, no token) is rebuilt losslessly as filled reservations", () => {
    const p = oldCarrierJobsCopy();
    const before = raw(p, (r) => r.prepare("SELECT * FROM carrier_jobs ORDER BY agent_id").all());
    expect(before).toHaveLength(3);
    const db = track(openDb({ path: p }));
    expect(columns(p, "carrier_jobs")).toEqual(CARRIER_JOBS_COLUMNS);
    expect(tables(p)).not.toContain("carrier_jobs_pre_reservation");
    const rows = db
      .prepare(
        "SELECT agent_id, workstream, name, ordinal, host, job, host_stop, launch, recorded_at, token FROM carrier_jobs ORDER BY agent_id",
      )
      .all() as Record<string, unknown>[];
    expect(rows.map(({ token: _, ...r }) => r)).toEqual([
      {
        agent_id: 3,
        workstream: "d",
        name: "w",
        ordinal: 1,
        host: "h",
        job: "old-job",
        host_stop: "stop {job}",
        launch: "intent",
        recorded_at: "r3",
      },
      {
        agent_id: 5,
        workstream: "d",
        name: "w",
        ordinal: 0,
        host: "h",
        job: "new-job",
        host_stop: "stop {job}",
        launch: "intent",
        recorded_at: "r5",
      },
      {
        agent_id: 7,
        workstream: "d",
        name: "v",
        ordinal: 0,
        host: "h2",
        job: "v-job",
        host_stop: "other {job}",
        launch: "intent",
        recorded_at: null,
      },
    ]);
    expect(new Set(rows.map((r) => r.token)).size).toBe(3);
    // Every rebuilt handle fences its name: the newest first.
    expect(getCarrierJobByName(db, "d", "w")?.job).toBe("new-job");
    expect(listCarrierJobsByName(db, "d", "w").map((j) => j.job)).toEqual(["new-job", "old-job"]);
    // A current file is not rebuilt again.
    db.close();
    const tokens = raw(p, (r) => r.prepare("SELECT token FROM carrier_jobs ORDER BY id").all());
    track(openDb({ path: p }));
    expect(raw(p, (r) => r.prepare("SELECT token FROM carrier_jobs ORDER BY id").all())).toEqual(
      tokens,
    );
  });

  for (const at of ["INSERT INTO carrier_jobs", "DROP TABLE carrier_jobs_pre_reservation"]) {
    it(`a failure in the carrier_jobs rebuild (${at.split(" ")[0]}) rolls back: the old table and every handle are kept`, () => {
      const p = oldCarrierJobsCopy();
      const before = raw(p, (r) => r.prepare("SELECT * FROM carrier_jobs ORDER BY agent_id").all());
      const oldColumns = columns(p, "carrier_jobs");
      const mine = new Database(p);
      const db = failingOn(mine, (sql) => sql.startsWith(at));
      expect(() => upgradeSchema(db)).toThrow("disk full");
      expect(mine.inTransaction).toBe(false);
      mine.close();
      expect(columns(p, "carrier_jobs")).toEqual(oldColumns);
      expect(tables(p)).not.toContain("carrier_jobs_pre_reservation");
      expect(
        raw(p, (r) => r.prepare("SELECT * FROM carrier_jobs ORDER BY agent_id").all()),
      ).toEqual(before);
      // ...and the file still upgrades afterwards, losslessly.
      const ok = track(openDb({ path: p }));
      expect(listCarrierJobs(ok).map((j) => j.job)).toEqual(["old-job", "new-job", "v-job"]);
    });
  }

  it("host profiles that predate the lease transport become session profiles with no stop", () => {
    const p = staleCopy();
    const db = track(openDb({ path: p }));
    expect(
      db.prepare("SELECT transport, stop, attach FROM host_profiles WHERE name = 'old'").get(),
    ).toEqual({ transport: "session", stop: null, attach: null });
  });

  it("refuses a v12 file untouched", () => {
    const p = baseCopy();
    raw(p, (r) => r.exec("UPDATE schema_version SET version = 12"));
    const bytes = readFileSync(p);
    expect(() => openDb({ path: p })).toThrow(SchemaTooOldError);
    expect(readFileSync(p).equals(bytes)).toBe(true);
  });
});

// ─── 2. Portable: kind and wave ───────────────────────────────────────

const M = "9f1c8a2e-0000-4000-8000-0000000000aa";
const M2 = "9f1c8a2e-0000-4000-8000-0000000000bb";
const BASE = 2_000_000_000_000;
const h = (w: number, machine = M): string =>
  formatHlc({ wallMs: BASE + w, counter: 0, machineId: machine });
const lput = (w: number, payload: Record<string, unknown>): LogOp => ({
  hlc: h(w),
  op: "put",
  key: "k",
  payload: JSON.stringify(payload),
});
let seq = 0;
const peer = (
  w: number,
  entity: string,
  key: string,
  payload: Record<string, unknown>,
  machine = M,
): Op => ({
  hlc: h(w, machine),
  machineId: machine,
  groupId: `g-${++seq}`,
  actor: "peer",
  intent: null,
  entity,
  key,
  op: "put",
  payload: JSON.stringify(payload),
});

describe("foldTask: kind and wave", () => {
  it("default work / null; per-field LWW; a null wave clears it", () => {
    expect(foldTask([lput(1, { title: "a" })], null, "a")).toMatchObject({
      kind: "work",
      wave: null,
    });
    const t = foldTask(
      [
        lput(3, { kind: "human" }),
        lput(1, { kind: "delegate", wave: "r1" }),
        lput(2, { wave: "r2" }),
      ],
      null,
      "a",
    );
    expect(t).toMatchObject({ kind: "human", wave: "r2" });
    expect(
      foldTask([lput(1, { wave: "r1" }), lput(2, { wave: null })], null, "a")?.wave,
    ).toBeNull();
  });

  it("an unknown or mistyped kind is dropped: the last known one stands, else work", () => {
    expect(
      foldTask([lput(1, { kind: "delegate" }), lput(2, { kind: "telemetry" })], null, "a")?.kind,
    ).toBe("delegate");
    expect(foldTask([lput(1, { kind: "telemetry" })], null, "a")?.kind).toBe("work");
    expect(foldTask([lput(1, { kind: 7 }), lput(2, { wave: 7 })], null, "a")).toMatchObject({
      kind: "work",
      wave: null,
    });
  });

  it("a dead life's kind and wave do not leak into the next life", () => {
    const t = foldTask(
      [lput(1, { kind: "delegate", wave: "r1" }), lput(3, { title: "x" })],
      h(2),
      "a",
    );
    expect(t).toMatchObject({ kind: "work", wave: null });
  });
});

describe("apply: kind and wave from peers", () => {
  let db: Db;
  const taskOf = (d: Db) =>
    d.prepare("SELECT kind, wave FROM tasks WHERE local_id = 'a'").get() as {
      kind: string;
      wave: string | null;
    };
  beforeEach(() => {
    db = fresh();
  });

  const early = [
    peer(1000, "task", "d/a", { title: "a", kind: "delegate", wave: "r1" }),
    peer(1001, "task", "d/a", { wave: "r2" }, M2),
  ];
  const late = [peer(2000, "task", "d/a", { kind: "human", wave: null })];

  it("converges in either arrival order, and a later null clears the wave", () => {
    for (const order of [
      [...early, ...late],
      [...late, ...early],
      [early[1] as Op, ...late, early[0] as Op],
    ]) {
      const x = fresh();
      for (const o of order) applyIncomingOp(x, o);
      expect(taskOf(x)).toEqual({ kind: "human", wave: null });
    }
  });

  it("a v1-era op without kind or wave lands as work / null", () => {
    applyIncomingOp(db, peer(1, "task", "d/a", { title: "a" }));
    expect(taskOf(db)).toEqual({ kind: "work", wave: null });
  });

  it("an unknown kind from a newer peer neither throws nor wedges the row", () => {
    applyIncomingOp(db, peer(1, "task", "d/a", { title: "a", kind: "delegate" }));
    expect(() => applyIncomingOp(db, peer(2, "task", "d/a", { kind: "quantum" }))).not.toThrow();
    expect(taskOf(db).kind).toBe("delegate");
    expect(() => applyIncomingOp(db, peer(3, "task", "d/b", { kind: "quantum" }))).not.toThrow();
    expect(db.prepare("SELECT kind FROM tasks WHERE local_id = 'b'").get()).toEqual({
      kind: "work",
    });
  });

  it("owner stays a local projection: kind/wave ops never assign an owner", () => {
    applyIncomingOp(db, peer(1, "task", "d/a", { kind: "delegate", wave: "r", owner_id: 1 }));
    expect(db.prepare("SELECT owner_id FROM tasks").get()).toEqual({ owner_id: null });
  });
});

describe("local writes: kind and wave", () => {
  it("are captured on insert and as changed-only puts; the CHECK refuses a bad kind", () => {
    const db = fresh();
    ensureWorkstream(db, "d");
    addTask(db, { workstream: "d", localId: "a", title: "a" });
    const puts = () =>
      (
        db.prepare("SELECT payload FROM ops WHERE entity = 'task' ORDER BY seq").all() as {
          payload: string;
        }[]
      ).map((r) => JSON.parse(r.payload) as Record<string, unknown>);
    expect(puts()[0]).toMatchObject({ kind: "work", wave: null });
    db.prepare("DELETE FROM ops").run();
    db.prepare("UPDATE tasks SET wave = 'r1'").run();
    expect(puts()).toEqual([{ wave: "r1" }]);
    db.prepare("DELETE FROM ops").run();
    db.prepare("UPDATE tasks SET wave = NULL, kind = 'human'").run();
    expect(puts()).toEqual([{ kind: "human", wave: null }]);
    expect(() => db.prepare("UPDATE tasks SET kind = 'bogus'").run()).toThrow(/CHECK/i);
    expect(TASK_KINDS).toEqual(["work", "delegate", "human"]);
  });

  it("a rebuild reproduces them, and drift names an uncaptured change", () => {
    const db = fresh();
    ensureWorkstream(db, "d");
    addTask(db, { workstream: "d", localId: "a", title: "a" });
    addTask(db, { workstream: "d", localId: "b", title: "b" });
    db.prepare("UPDATE tasks SET kind = 'delegate', wave = 'r1' WHERE local_id = 'a'").run();
    expect(checkDrift(db).clean).toBe(true);
    const target = join(dir, `rebuilt-${++n}.db`);
    rebuildInto(db, { targetPath: target });
    expect(
      raw(target, (r) =>
        r.prepare("SELECT local_id, kind, wave FROM tasks ORDER BY local_id").all(),
      ),
    ).toEqual([
      { local_id: "a", kind: "delegate", wave: "r1" },
      { local_id: "b", kind: "work", wave: null },
    ]);
    for (const [sql, field] of [
      ["UPDATE tasks SET kind = 'human' WHERE local_id = 'b'", "kind"],
      ["UPDATE tasks SET wave = 'zz' WHERE local_id = 'b'", "wave"],
    ] as const) {
      withCaptureSuppressed(db, () => db.prepare(sql).run());
      expect(checkDrift(db).records[0]).toMatchObject({ table: "tasks", key: "d/b", field });
      db.prepare("UPDATE tasks SET kind = 'work', wave = NULL WHERE local_id = 'b'").run();
      expect(checkDrift(db).clean).toBe(true);
    }
  });
});

describe("segments: kind and wave ride v2 lines", () => {
  const line = (payload: Record<string, unknown>) =>
    encodeSegmentLine({
      hlc: h(1),
      machineId: M,
      groupId: "g",
      intent: null,
      actor: null,
      entity: "task",
      key: "d/a",
      op: "put",
      payload: JSON.stringify(payload),
    });

  it.each(["kind", "wave"])("a v2 line round-trips %s", (field) => {
    const d = decodeLine(line({ [field]: "x" }));
    expect(d.ok && JSON.parse(d.payloadText)).toEqual({ [field]: "x" });
  });

  it("schema 13's fields need no new format (v2, still read; v3 adds only actionContext)", () => {
    expect(SEGMENT_FORMAT_VERSION).toBe(3);
  });
});

// ─── 3. Machine-local ─────────────────────────────────────────────────

describe("machine-local state", () => {
  it("the new tables are classified machine-local, never portable, and listed as expected", () => {
    for (const t of NEW_TABLES) {
      expect(MACHINE_LOCAL_TABLES).toContain(t);
      expect(PORTABLE_TABLES as readonly string[]).not.toContain(t);
      expect(EXPECTED_TABLES).toContain(t);
    }
    expect(EXPECTED_TABLES).toHaveLength(37);
    expect(PORTABLE_TABLES).toEqual([
      "checks",
      "decision_sets",
      "landing_receipts",
      "task_edges",
      "task_notes",
      "tasks",
      "workstreams",
    ]);
  });

  it("writes to them and to agents.spawner/host/collected_head leave no ops", () => {
    const db = fresh();
    ensureWorkstream(db, "d");
    addTask(db, { workstream: "d", localId: "a", title: "a" });
    insertAgent(db, { name: "w1", workstream: "d", paneId: "%1" });
    const ops = () => db.prepare("SELECT COUNT(*) AS c FROM ops").get();
    const before = ops();
    const tid = (db.prepare("SELECT id FROM tasks").get() as { id: number }).id;
    db.prepare(
      "INSERT INTO delegate_calls (task_id, caller, call_id, state, updated_at) VALUES (?, 'ws/o', 'c1', 'queued', 'n')",
    ).run(tid);
    db.prepare("INSERT INTO wait_cursors (caller, ref) VALUES ('c', 'r')").run();
    registerOwnedWait(db, "c", [{ kind: "task", workstream: "d", id: "a" }]);
    const w = beginWait(db, "c");
    endWait(db, "c", w?.generation ?? -1, []);
    db.prepare("INSERT INTO agent_settles (agent_id, incarnation, runs) VALUES (1, 'i', 1)").run();
    db.prepare(
      "INSERT INTO host_profiles (name, shell, exec, fetch, repo) VALUES ('h', 's', 'e', 'f', 'r')",
    ).run();
    db.prepare(
      `INSERT INTO spawn_receipts (task_id, attempt_key, name, workstream, request_sha, msg_id, state, created_at, updated_at)
       VALUES (?, 'manual:a', 'w1', 'd', 'sha', 'm', 'reserved', 'n', 'n')`,
    ).run(tid);
    db.prepare("UPDATE spawn_receipts SET state = 'sent'").run();
    db.prepare(
      "UPDATE agents SET spawner = 'x/y', host = 'h', collected_head = 'abc', gate_token = 't'",
    ).run();
    expect(ops()).toEqual(before);
  });

  it("delegate_calls: cascades with its task; state, call_id and task are constrained", () => {
    const db = fresh();
    ensureWorkstream(db, "d");
    addTask(db, { workstream: "d", localId: "a", title: "a" });
    addTask(db, { workstream: "d", localId: "b", title: "b" });
    const [a, b] = (db.prepare("SELECT id FROM tasks ORDER BY id").all() as { id: number }[]).map(
      (r) => r.id,
    );
    const ins = (task: number | undefined, callId: string, state = "queued") =>
      db
        .prepare(
          "INSERT INTO delegate_calls (task_id, caller, call_id, state, updated_at) VALUES (?, 'ws/o', ?, ?, 'n')",
        )
        .run(task, callId, state);
    for (const s of DELEGATE_CALL_STATES) {
      db.prepare("DELETE FROM delegate_calls").run();
      expect(() => ins(a, `c-${s}`, s)).not.toThrow();
    }
    expect(() => ins(a, "c-x", "bogus")).toThrow(/CHECK/i);
    expect(() => ins(a, "c-dup")).toThrow(/UNIQUE|PRIMARY/i); // one call per task
    expect(() => ins(b, "c-done", "done")).not.toThrow();
    expect(() => ins(a, "c-done")).toThrow(); // call_id unique
    expect(() => ins(999, "c-orphan")).toThrow(/FOREIGN KEY/i);
    db.prepare("DELETE FROM tasks WHERE id = ?").run(a);
    expect(db.prepare("SELECT task_id FROM delegate_calls").all()).toEqual([{ task_id: b }]);
  });

  it("agent_settles outlive the agent and the task (replay evidence is not cascaded away)", () => {
    const db = fresh();
    ensureWorkstream(db, "d");
    addTask(db, { workstream: "d", localId: "a", title: "a" });
    insertAgent(db, { name: "w1", workstream: "d", paneId: "%1" });
    const agent = (db.prepare("SELECT id FROM agents").get() as { id: number }).id;
    const task = (db.prepare("SELECT id FROM tasks").get() as { id: number }).id;
    db.prepare(
      "INSERT INTO agent_settles (agent_id, incarnation, runs, task_id) VALUES (?, 'i', 1, ?)",
    ).run(agent, task);
    expect(() =>
      db
        .prepare("INSERT INTO agent_settles (agent_id, incarnation, runs) VALUES (?, 'i', 1)")
        .run(agent),
    ).toThrow(/UNIQUE|PRIMARY/i);
    db.prepare("DELETE FROM agents").run();
    db.prepare("DELETE FROM tasks").run();
    db.prepare("DELETE FROM workstreams").run();
    expect(
      db.prepare("SELECT agent_id, incarnation, runs, task_id FROM agent_settles").all(),
    ).toEqual([{ agent_id: agent, incarnation: "i", runs: 1, task_id: task }]);
    // A new agent never reuses the id, so the old evidence cannot be mistaken for its own.
    ensureWorkstream(db, "d");
    insertAgent(db, { name: "w1", workstream: "d", paneId: "%2" });
    expect((db.prepare("SELECT id FROM agents").get() as { id: number }).id).toBeGreaterThan(agent);
  });

  it("spawn_receipts: keyed per (task, attempt), state is checked, rows cascade with the task but NOT with the agent", () => {
    const db = fresh();
    ensureWorkstream(db, "d");
    addTask(db, { workstream: "d", localId: "a", title: "a" });
    const agent = insertAgent(db, { name: "w", workstream: "d", paneId: "%1" });
    const tid = (db.prepare("SELECT id FROM tasks").get() as { id: number }).id;
    const ins = (key: string, state: string) =>
      db
        .prepare(
          `INSERT INTO spawn_receipts (task_id, attempt_key, name, workstream, request_sha, msg_id, agent_id, pane_id, state, created_at, updated_at)
           VALUES (?, ?, 'w', 'd', 'sha', 'm', ?, '%1', ?, 'n', 'n')`,
        )
        .run(tid, key, agent.incarnation, state);
    ins("manual:a", "sent");
    expect(() => ins("manual:a", "sent")).toThrow(/UNIQUE|PRIMARY/);
    expect(() => ins("manual:b", "bogus")).toThrow(/CHECK/);
    // No FK to agents: the receipt outlives the agent it names.
    db.prepare("DELETE FROM agents").run();
    expect(db.prepare("SELECT agent_id FROM spawn_receipts").all()).toEqual([
      { agent_id: agent.incarnation },
    ]);
    db.prepare("DELETE FROM tasks").run();
    expect(db.prepare("SELECT COUNT(*) AS c FROM spawn_receipts").get()).toEqual({ c: 0 });
  });

  it("host_channels: one row per (host, holder); kind and its identity columns are checked", () => {
    const db = fresh();
    const ins = (sql: string) => db.prepare(`INSERT INTO host_channels ${sql}`).run();
    const cols = "(host, holder, kind, token, pid, agent_id, pane_id, opened_at)";
    ins(`${cols} VALUES ('h', 'a', 'transient', 't', 1, NULL, NULL, 'n')`);
    expect(() => ins(`${cols} VALUES ('h', 'a', 'transient', 't2', 1, NULL, NULL, 'n')`)).toThrow(
      /UNIQUE|PRIMARY/,
    );
    expect(() => ins(`${cols} VALUES ('h', 'b', 'bogus', 't', 1, NULL, NULL, 'n')`)).toThrow(
      /CHECK/,
    );
    expect(() => ins(`${cols} VALUES ('h', 'c', 'transient', 't', NULL, NULL, NULL, 'n')`)).toThrow(
      /CHECK/,
    );
    expect(() => ins(`${cols} VALUES ('h', 'd', 'attached', 't', NULL, 1, NULL, 'n')`)).toThrow(
      /CHECK/,
    );
    ins(`${cols} VALUES ('h', 'e', 'attached', 't', NULL, 1, '%1', 'n')`);
    // Local: no ops, no FK to the profile or the agent.
    expect(db.prepare("SELECT COUNT(*) AS c FROM ops").get()).toEqual({ c: 0 });
  });

  it("host_profiles.max_sessions must be positive (or null); wait_cursors is keyed per caller and ref", () => {
    const db = fresh();
    const prof = (max: number | null) =>
      db
        .prepare(
          "INSERT OR REPLACE INTO host_profiles (name, shell, exec, fetch, repo, max_sessions) VALUES ('h', 's', 'e', 'f', 'r', ?)",
        )
        .run(max);
    expect(() => prof(0)).toThrow(/CHECK/i);
    expect(() => prof(-1)).toThrow(/CHECK/i);
    expect(() => prof(null)).not.toThrow();
    expect(() => prof(2)).not.toThrow();
    expect(() =>
      db.prepare("INSERT INTO host_profiles (name, shell, exec) VALUES ('x','s','e')").run(),
    ).toThrow(/NOT NULL/i);
    const cur = db.prepare(
      "INSERT INTO wait_cursors (caller, ref, incarnation, runs) VALUES (?, ?, 'i', 1)",
    );
    cur.run("a", "r");
    cur.run("b", "r");
    cur.run("a", "s");
    expect(() => cur.run("a", "r")).toThrow(/UNIQUE|PRIMARY/i);
  });

  it("a rebuild reports the machine-local tables' rows as lost, not silently dropped", () => {
    const db = fresh();
    ensureWorkstream(db, "d");
    addTask(db, { workstream: "d", localId: "a", title: "a" });
    const tid = (db.prepare("SELECT id FROM tasks").get() as { id: number }).id;
    db.prepare(
      "INSERT INTO delegate_calls (task_id, caller, call_id, state, updated_at) VALUES (?, 'c', 'c1', 'done', 'n')",
    ).run(tid);
    db.prepare("INSERT INTO wait_cursors (caller, ref) VALUES ('c', 'r')").run();
    db.prepare("INSERT INTO wait_cursors (caller, ref) VALUES ('c', 's')").run();
    registerOwnedWait(db, "c", [{ kind: "task", workstream: "d", id: "a" }]);
    db.prepare("INSERT INTO agent_settles (agent_id, incarnation, runs) VALUES (1, 'i', 1)").run();
    db.prepare(
      "INSERT INTO host_profiles (name, shell, exec, fetch, repo) VALUES ('h','s','e','f','r')",
    ).run();
    db.prepare(
      `INSERT INTO spawn_receipts (task_id, attempt_key, name, workstream, request_sha, msg_id, state, created_at, updated_at)
       VALUES (?, 'manual:a', 'w', 'd', 'sha', 'm', 'sent', 'n', 'n')`,
    ).run(tid);
    db.prepare(
      "INSERT INTO host_channels (host, holder, kind, token, pid, opened_at) VALUES ('h', 'x', 'transient', 't', 1, 'n')",
    ).run();
    reserveCarrierJob(db, { workstream: "d", name: "w", host: "h", hostStop: "stop {job}" });
    const report = rebuildInto(db, { targetPath: join(dir, `rb-${++n}.db`) });
    expect(report.machineLocalLost).toEqual(
      expect.arrayContaining([
        { table: "delegate_calls", rows: 1 },
        { table: "wait_cursors", rows: 2 },
        { table: "wait_registrations", rows: 1 },
        { table: "agent_settles", rows: 1 },
        { table: "host_profiles", rows: 1 },
        { table: "host_channels", rows: 1 },
        { table: "spawn_receipts", rows: 1 },
        { table: "carrier_jobs", rows: 1 },
      ]),
    );
  });
});
