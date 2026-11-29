// Capture revision 10's two history additions (sync v3, slice 4, unit M1):
//   #18  a delegate call's admission step (queued/starting/running/refused) is a
//        machine-local `delegate-state` op under the call task's key, so the
//        call workstream's latestSeq moves; it never reaches a segment.
//   #20  a `task.claim` that hands the task to an agent records the claimant's
//        workstream (`agent_workstream`) beside owner_id; nothing else does.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertAgent } from "../src/agents.js";
import { type Db, openDb } from "../src/db.js";
import { finishDelegate, markDelegate, registerDelegateCall } from "../src/delegates.js";
import { latestSeq } from "../src/logs.js";
import { flushSegment } from "../src/segments.js";
import { claimTask, releaseTask } from "../src/tasks/claim.js";
import { addTask } from "../src/tasks/edit.js";
import { ensureWorkstream } from "../src/workstream.js";
import { rmFixtureDir } from "./_fs.js";

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-capture-rev10-"));
  db = openDb({ path: join(dir, "mu.db") });
});

afterEach(() => {
  try {
    db.close();
  } catch {}
  rmFixtureDir(dir);
});

const opsOf = (entity: string) =>
  db
    .prepare("SELECT seq, key, intent, actor, payload FROM ops WHERE entity = ? ORDER BY seq")
    .all(entity) as { seq: number; key: string; intent: string; actor: string; payload: string }[];

describe("#18 delegate-state ops", () => {
  const register = (callId = "pi:s1:c1", state: "queued" | "starting" = "queued") =>
    registerDelegateCall(db, {
      callId,
      caller: "pi:s1",
      workstream: "scratch",
      request: { text: "refute f1" },
      record: { workstream: "elsewhere", task: "judged" },
      state,
    }).call;

  beforeEach(() => {
    addTask(db, { workstream: "elsewhere", localId: "judged", title: "judged" });
  });

  it("registration emits none; each admission step emits one under the call task's key", () => {
    const c = register();
    expect(opsOf("delegate-state")).toEqual([]);

    const before = latestSeq(db, "scratch");
    markDelegate(db, c.callId, "starting");
    const afterStart = latestSeq(db, "scratch");
    expect(afterStart).toBeGreaterThan(before);
    markDelegate(db, c.callId, "running", { agent: "d1" });
    const afterRun = latestSeq(db, "scratch");
    // `running` changes no task row: only the delegate-state op moves the cursor.
    expect(afterRun).toBeGreaterThan(afterStart);

    const ops = opsOf("delegate-state");
    expect(ops.map((o) => [o.key, o.intent, JSON.parse(o.payload)])).toEqual([
      [
        `scratch/${c.task}`,
        "delegate.starting",
        { call_id: c.callId, from: "queued", to: "starting" },
      ],
      [
        `scratch/${c.task}`,
        "delegate.running",
        { call_id: c.callId, from: "starting", to: "running" },
      ],
    ]);
    expect(ops.at(-1)?.seq).toBe(afterRun);
    // The record target's workstream is untouched by the admission steps.
  });

  it("refused and queued (reissue) emit; finish, metadata-only updates and rejected CAS do not", () => {
    const c = register("pi:s1:c2", "starting");
    markDelegate(db, c.callId, "refused", { error: "full" });
    markDelegate(db, c.callId, "queued");
    expect(opsOf("delegate-state").map((o) => o.intent)).toEqual([
      "delegate.refused",
      "delegate.queued",
    ]);
    // A rejected compare-and-set writes nothing.
    expect(() => markDelegate(db, c.callId, "running")).toThrow();
    // A metadata-only update, and one outside the delegate intent, write nothing.
    db.prepare("UPDATE delegate_calls SET error = 'x' WHERE call_id = ?").run(c.callId);
    db.prepare("UPDATE delegate_calls SET state = 'starting' WHERE call_id = ?").run(c.callId);
    expect(opsOf("delegate-state")).toHaveLength(2);

    const d = register("pi:s1:c3", "starting");
    markDelegate(db, d.callId, "running");
    const n = opsOf("delegate-state").length;
    finishDelegate(db, d.callId, { outcome: "done", text: "VERDICT: CONFIRMED ok", author: "d" });
    expect(opsOf("delegate-state")).toHaveLength(n);
  });

  it("a rolled-back step leaves no op", () => {
    const c = register("pi:s1:c4");
    expect(() =>
      db.transaction(() => {
        markDelegate(db, c.callId, "starting");
        throw new Error("boom");
      })(),
    ).toThrow("boom");
    expect(opsOf("delegate-state")).toEqual([]);
  });

  it("never leaks into a sync segment", async () => {
    const c = register("pi:s1:c5", "starting");
    markDelegate(db, c.callId, "running");
    expect(opsOf("delegate-state")).toHaveLength(1);
    const sync = join(dir, "sync");
    mkdirSync(sync);
    await flushSegment(db, sync);
    const text = readdirSync(sync)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => readFileSync(join(sync, f), "utf8"))
      .join("");
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain("delegate-state");
  });
});

describe("#20 claimant workstream on task.claim", () => {
  beforeEach(() => {
    ensureWorkstream(db, "auth");
    addTask(db, { workstream: "auth", localId: "t1", title: "T" });
  });

  const lastClaim = () => {
    const rows = opsOf("task").filter((o) => o.intent === "task.claim");
    return JSON.parse(rows.at(-1)?.payload ?? "{}") as Record<string, unknown>;
  };

  it("records the agent's workstream when owner_id changes to an agent", async () => {
    const a = insertAgent(db, { name: "worker-1", workstream: "auth", paneId: "%1" });
    await claimTask(db, "t1", { workstream: "auth", agentName: "worker-1" });
    expect(lastClaim()).toMatchObject({ owner_id: a.incarnation, agent_workstream: "auth" });
  });

  it("a cross-workstream claimant names its own workstream", async () => {
    insertAgent(db, { name: "w2", workstream: "crew", paneId: "%2" });
    await claimTask(db, "t1", { workstream: "auth", agentName: "w2", agentWorkstream: "crew" });
    expect(lastClaim()).toMatchObject({ agent_workstream: "crew" });
  });

  it("--self, release and a raw owner update add no field", async () => {
    await claimTask(db, "t1", { workstream: "auth", self: true, actor: "me" });
    expect(lastClaim()).not.toHaveProperty("agent_workstream");
    releaseTask(db, "t1", { workstream: "auth" });
    const a = insertAgent(db, { name: "worker-3", workstream: "auth", paneId: "%3" });
    db.prepare("UPDATE tasks SET owner_id = ? WHERE local_id = 't1'").run(a.incarnation);
    const payloads = opsOf("task").map((o) => JSON.parse(o.payload) as Record<string, unknown>);
    expect(payloads.filter((p) => "agent_workstream" in p)).toEqual([]);
  });
});
