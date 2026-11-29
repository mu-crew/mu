// The hooks channel's pane report on OSC 7501 + the Stop recorder's turn row:
// the mapping, the send gate, the ack helpers, and the liveness guard.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertAgent } from "../src/agents.js";
import {
  busyFlip,
  eventArrived,
  freshStarted,
  type HooksPane,
  hooksPaneOf,
  pollPane,
  readHooksPane,
  runInNewSession,
  runStarted,
  sendGate,
  settledRuns,
} from "../src/channels/hooks-pane.js";
import { type Db, openDb } from "../src/db.js";
import { type ProcessRow, setProcessTableReaderForTests } from "../src/hook-chain.js";
import { recordStop } from "../src/hook-record.js";
import type { PaneProgram } from "../src/mux/types.js";
import { type MuxBackend, setMuxForTests, tmuxBackend } from "../src/mux.js";
import { setSleepForTests } from "../src/tmux.js";

const NOW = 1_800_000_000_000;
const STALE = 600_000;

const program = (o: Partial<PaneProgram> & Pick<PaneProgram, "state">): PaneProgram => ({
  kind: null,
  msg: null,
  sinceMs: NOW,
  ...o,
});
const turn = (o: Partial<Parameters<typeof hooksPaneOf>[1] & object> = {}) => ({
  sessionId: "s1",
  turns: 2,
  lastText: "hello",
  lastTextTurn: 2,
  updatedAt: NOW - 5,
  generationId: null,
  pendingText: null,
  ...o,
});

describe("hooksPaneOf: the OSC record and the turn row, as one report", () => {
  it("working is running, with the turn row's facts", () => {
    expect(hooksPaneOf(program({ state: "working" }), turn())).toEqual({
      state: "working",
      activity: "running",
      attention: [],
      sessionId: "s1",
      runCount: 2,
      updatedAt: NOW,
      blocked: null,
      error: null,
      errorAt: null,
      lastText: "hello",
      lastTextRun: 2,
      confirmed: true,
    });
  });

  it("idle and done are stopped; done carries the done attention", () => {
    expect(hooksPaneOf(program({ state: "idle" }), turn())).toMatchObject({
      state: "idle",
      activity: "stopped",
      attention: [],
    });
    expect(hooksPaneOf(program({ state: "done" }), turn())).toMatchObject({
      state: "done",
      activity: "stopped",
      attention: ["done"],
    });
  });

  it("error is stopped, with its message and the record's time", () => {
    expect(hooksPaneOf(program({ state: "error", msg: "overloaded" }), turn())).toMatchObject({
      state: "error",
      activity: "stopped",
      attention: ["error"],
      error: "overloaded",
      errorAt: NOW,
    });
    expect(hooksPaneOf(program({ state: "error" }), turn())).toMatchObject({ error: "" });
  });

  it("a permission dialog is blocked, and the turn is still open", () => {
    expect(
      hooksPaneOf(program({ state: "blocked", kind: "permission", msg: "Bash" }), turn()),
    ).toMatchObject({
      state: "blocked",
      activity: "running",
      attention: ["blocked"],
      blocked: "Bash",
    });
    expect(hooksPaneOf(program({ state: "blocked", kind: "permission" }), undefined).blocked).toBe(
      "a permission dialog",
    );
  });

  it.each([null, "question"])("blocked kind=%s is idle-like and sendable (D8)", (kind) => {
    const pane = hooksPaneOf(program({ state: "blocked", kind, msg: "pick one" }), turn());
    expect(pane).toMatchObject({ state: "idle", activity: "stopped", blocked: null });
    expect(sendGate(pane, NOW, STALE)).toEqual({ ok: true });
  });

  it("no turn row: no session, count or text; time falls back to the row", () => {
    expect(hooksPaneOf(program({ state: "idle", sinceMs: null }), undefined)).toMatchObject({
      sessionId: null,
      runCount: null,
      lastText: null,
      lastTextRun: null,
      updatedAt: null,
    });
    expect(hooksPaneOf(program({ state: "idle", sinceMs: null }), turn()).updatedAt).toBe(NOW - 5);
  });

  it("a turn row at zero turns is a session seen, not a settled turn (D6)", () => {
    const pane = hooksPaneOf(
      program({ state: "idle" }),
      turn({ turns: 0, lastText: null, lastTextTurn: null }),
    );
    expect(pane).toMatchObject({ sessionId: "s1", runCount: 0, lastText: null, lastTextRun: null });
    expect(settledRuns(pane)).toBe(0);
  });

  it("a dead harness is crashed whatever its stale record says", () => {
    const pane = hooksPaneOf(program({ state: "working" }), turn(), true);
    expect(pane).toMatchObject({ state: "crashed", attention: ["crashed"], blocked: null });
    expect(sendGate(pane, NOW, STALE)).toEqual({
      ok: false,
      state: "unknown",
      reason: "its harness crashed",
    });
  });
});

describe("sendGate", () => {
  const gate = (p: HooksPane | undefined) => sendGate(p, NOW + 1000, STALE);
  it("refuses a running pane, a permission dialog and a pane with no record; passes a stopped one", () => {
    expect(gate(hooksPaneOf(program({ state: "working" }), turn()))).toMatchObject({
      ok: false,
      state: "running",
    });
    expect(
      gate(hooksPaneOf(program({ state: "blocked", kind: "permission", msg: "Bash" }), turn())),
    ).toEqual({ ok: false, state: "blocked", reason: "Bash" });
    expect(gate(undefined)).toMatchObject({ ok: false, state: "unknown" });
    for (const state of ["idle", "done", "error"] as const) {
      expect(gate(hooksPaneOf(program({ state }), turn()))).toEqual({ ok: true });
    }
  });

  it("a running record unchanged for longer than the stale window reads unknown", () => {
    const pane = hooksPaneOf(program({ state: "working", sinceMs: NOW - STALE - 5000 }), turn());
    expect(sendGate(pane, NOW, STALE)).toMatchObject({ ok: false, state: "unknown" });
  });
});

describe("acks: a busy flip or a turns rise", () => {
  const at = (state: PaneProgram["state"], o: Parameters<typeof turn>[0] = {}, p = {}) =>
    hooksPaneOf(program({ state, ...p }), turn(o));
  const idle = at("idle");

  it("a busy flip confirms, before the turn settles", () => {
    expect(busyFlip(idle, at("working"))).toBe(true);
    expect(runStarted(idle, at("working"))).toBe(true);
    expect(runStarted(idle, at("blocked", {}, { kind: "permission" }))).toBe(true);
  });

  it("a turn that finished between two polls still confirms: the count rose", () => {
    const after = at("idle", { turns: 3 });
    expect(busyFlip(idle, after)).toBe(false);
    expect(runStarted(idle, after)).toBe(true);
    expect(eventArrived(idle, after)).toBe(true);
  });

  it("nothing moved: unconfirmed, never a guess", () => {
    expect(runStarted(idle, at("idle"))).toBe(false);
    expect(runStarted(idle, undefined)).toBe(false);
    expect(runStarted(undefined, at("working"))).toBe(false);
  });

  it("a forced send into a busy pane shows no flip, only a rise", () => {
    const busy = at("working");
    expect(runStarted(busy, at("working"))).toBe(false);
    expect(runStarted(busy, at("idle", { turns: 3 }))).toBe(true);
  });

  it("a baseline with no turn row reads as zero turns: only a first turn confirms", () => {
    const none = hooksPaneOf(program({ state: "idle" }), undefined);
    expect(runStarted(none, at("idle", { turns: 1 }))).toBe(true);
    expect(runStarted(none, at("idle", { turns: 2 }))).toBe(false);
  });

  it("a settled turn in another session confirms", () => {
    expect(runStarted(idle, at("idle", { sessionId: "s2", turns: 1 }))).toBe(true);
  });

  it("settledRuns is the turn count in every state; none without a record", () => {
    expect(settledRuns(at("working"))).toBe(2);
    expect(settledRuns(at("idle"))).toBe(2);
    expect(settledRuns(hooksPaneOf(program({ state: "working" }), undefined))).toBe(0);
    expect(settledRuns({ ...idle, activity: null, runCount: null })).toBeUndefined();
  });

  it("freshStarted: a busy flip or another session; same session with turns kept is not it", () => {
    expect(freshStarted(idle, at("working"))).toBe(true);
    expect(freshStarted(idle, at("idle", { sessionId: "s2", turns: 0 }))).toBe(true);
    expect(freshStarted(idle, at("idle"))).toBe(false);
    expect(freshStarted(idle, undefined)).toBe(false);
    const noSession = hooksPaneOf(program({ state: "idle" }), undefined);
    expect(freshStarted(noSession, at("idle", { sessionId: "s2", turns: 0 }))).toBe(true);
  });

  it("runInNewSession: a settled run in another session only; a busy flip alone is the old session's", () => {
    expect(runInNewSession(idle, at("idle", { sessionId: "s2", turns: 1 }))).toBe(true);
    expect(runInNewSession(idle, at("working"))).toBe(false);
    expect(runInNewSession(idle, at("idle", { sessionId: "s2", turns: 0 }))).toBe(false);
  });

  it("eventArrived: a state change, or a later record time", () => {
    expect(eventArrived(idle, at("working"))).toBe(true);
    expect(eventArrived(idle, at("idle", {}, { sinceMs: NOW + 1 }))).toBe(true);
    expect(eventArrived(idle, at("idle"))).toBe(false);
  });
});

describe("readHooksPane: the multiplexer's record and the recorder's row", () => {
  let dir: string;
  let db: Db;
  let current: PaneProgram | undefined;
  let pid: number | undefined;
  let table: Map<number, ProcessRow> | null;
  const proc = (pid: number, ppid: number, args: string): ProcessRow => ({
    pid,
    ppid,
    started: 1,
    args,
  });
  const mux = (): MuxBackend => ({
    ...tmuxBackend,
    name: "tmux",
    paneProgram: async () => current,
    panePid: async () => pid,
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mu-hooks-pane-"));
    db = openDb({ path: join(dir, "mu.db") });
    current = undefined;
    pid = 100;
    table = new Map([[100, proc(100, 1, "/usr/local/bin/claude --dangerously-skip-permissions")]]);
    setProcessTableReaderForTests(() => table);
    setMuxForTests(mux());
    setSleepForTests(async () => {});
  });
  afterEach(() => {
    setMuxForTests(undefined);
    setProcessTableReaderForTests(null);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const stop = (text: string, session = "s1") =>
    recordStop(
      db,
      { paneId: "%3", identity: null },
      { session_id: session, last_assistant_message: text },
    );

  it("no OSC record: undefined (unknown), whatever the turn row says", async () => {
    stop("hi");
    expect(await readHooksPane("%3", null, db)).toBeUndefined();
  });

  it("running: the record's state with the turn row's session, count and text", async () => {
    stop("one");
    stop("two");
    current = program({ state: "working", sinceMs: Date.now() });
    expect(await readHooksPane("%3", null, db)).toMatchObject({
      state: "working",
      activity: "running",
      sessionId: "s1",
      runCount: 2,
      lastText: "two",
      lastTextRun: 2,
    });
  });

  it("without a database there is a state but no session, count or text", async () => {
    current = program({ state: "idle", sinceMs: Date.now() });
    expect(await readHooksPane("%3")).toMatchObject({
      state: "idle",
      sessionId: null,
      runCount: null,
      lastText: null,
    });
  });

  it("a fast turn between polls: idle -> idle with the count up still confirms", async () => {
    stop("one");
    current = program({ state: "idle", sinceMs: Date.now() });
    const before = await readHooksPane("%3", null, db);
    stop("two");
    const done = await pollPane("%3", 0, (p) => runStarted(before, p), null, db);
    expect(done).toMatchObject({ runCount: 2, lastText: "two" });
  });

  it("stale working record of a dead harness (kill -9) reads crashed", async () => {
    current = program({ state: "working", sinceMs: Date.now() });
    table = new Map(); // the pane's first process is gone
    const pane = await readHooksPane("%3", null, db);
    expect(pane).toMatchObject({ state: "crashed", attention: ["crashed"] });
    expect(sendGate(pane, Date.now(), STALE)).toMatchObject({ ok: false, state: "unknown" });
  });

  it("stale blocked-permission record of a dead harness reads crashed, not blocked", async () => {
    current = program({ state: "blocked", kind: "permission", msg: "Bash", sinceMs: Date.now() });
    table = new Map([[100, proc(100, 1, "-zsh")]]); // the pane fell back to its shell
    const pane = await readHooksPane("%3", null, db);
    expect(pane).toMatchObject({ state: "crashed", blocked: null });
    expect(sendGate(pane, Date.now(), STALE)).toMatchObject({
      ok: false,
      state: "unknown",
      reason: "its harness crashed",
    });
  });

  it("a harness below a launcher counts as alive; a launcher with no harness yet is trusted", async () => {
    current = program({ state: "idle", sinceMs: Date.now() });
    table = new Map([
      [100, proc(100, 1, "/opt/launcher/run-agent")],
      [101, proc(101, 100, "/opt/codex/bin/codex.real --yolo")],
    ]);
    expect((await readHooksPane("%3", null, db))?.state).toBe("idle");
    table = new Map([[100, proc(100, 1, "/opt/launcher/run-agent")]]);
    expect((await readHooksPane("%3", null, db))?.state).toBe("idle");
  });

  it("an unreadable process table or pane pid trusts the record", async () => {
    current = program({ state: "working", sinceMs: Date.now() });
    table = null;
    expect((await readHooksPane("%3", null, db))?.state).toBe("working");
    table = new Map();
    pid = undefined;
    expect((await readHooksPane("%3", null, db))?.state).toBe("working");
  });

  it("the agent row's harness is the one looked for", async () => {
    current = program({ state: "idle", sinceMs: Date.now() });
    // A shell with a *different* harness below it is not the agent's harness.
    insertAgent(db, { name: "w1", workstream: "ws", paneId: "%3", cli: "codex", command: "codex" });
    table = new Map([
      [100, proc(100, 1, "-bash")],
      [101, proc(101, 100, "/usr/local/bin/claude")],
    ]);
    expect((await readHooksPane("%3", null, db))?.state).toBe("crashed");
    table.set(102, proc(102, 100, "/opt/codex/bin/codex.real"));
    expect((await readHooksPane("%3", null, db))?.state).toBe("idle");
  });
});
