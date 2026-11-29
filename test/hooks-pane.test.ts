// The hooks channel's pane report on OSC 7501 + the Stop recorder's turn row:
// the mapping, the send gate, the ack helpers, and the liveness guard.

import { mkdtempSync, renameSync, rmSync } from "node:fs";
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
  NO_RECORD,
  pollPane,
  readHooksPane,
  readHooksPaneResult,
  resetHooksPaneForTests,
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
import { withEnv } from "./_env.js";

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

  it("no turn row: no session, count or text; updatedAt is the record's time, never the row's", () => {
    expect(hooksPaneOf(program({ state: "idle", sinceMs: null }), undefined)).toMatchObject({
      sessionId: null,
      runCount: null,
      lastText: null,
      lastTextRun: null,
      updatedAt: null,
    });
    // A turn row never stands in for the record's time: it would age a running pane wrongly.
    expect(hooksPaneOf(program({ state: "working", sinceMs: null }), turn()).updatedAt).toBeNull();
  });

  it("an idle first-prompt harness with no turn row is 'agent row, no session yet' (activity null)", () => {
    const pane = hooksPaneOf(program({ state: "idle" }), undefined, { noSessionYet: true });
    expect(pane).toMatchObject({ state: null, activity: null, attention: [], blocked: null });
    expect(settledRuns(pane)).toBeUndefined();
    // Working, blocked on a permission dialog, or a turn row: a known pane.
    expect(
      hooksPaneOf(program({ state: "working" }), undefined, { noSessionYet: true }).activity,
    ).toBe("running");
    expect(hooksPaneOf(program({ state: "idle" }), turn(), { noSessionYet: false }).activity).toBe(
      "stopped",
    );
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
    const pane = hooksPaneOf(program({ state: "working" }), turn(), { crashed: true });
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

  it("a forced send into a busy pane is not confirmed by the already-running turn's own Stop (+1), only by a subsequent turn (+2)", () => {
    const busy = at("working");
    expect(runStarted(busy, at("working"))).toBe(false);
    expect(runStarted(busy, at("idle", { turns: 3 }))).toBe(false);
    expect(runStarted(busy, at("idle", { turns: 4 }))).toBe(true);
  });

  it("a baseline with no turn row reads as zero turns: any settled turn confirms (two can finish before the first poll)", () => {
    const none = hooksPaneOf(program({ state: "idle" }), undefined);
    expect(runStarted(none, at("idle", { turns: 1 }))).toBe(true);
    expect(runStarted(none, at("idle", { turns: 2 }))).toBe(true);
    expect(runStarted(none, hooksPaneOf(program({ state: "idle" }), undefined))).toBe(false);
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

  it("freshStarted: another session or a reset; a busy flip in the same session is a prompt, not a fresh one", () => {
    expect(freshStarted(idle, at("idle", { sessionId: "s2", turns: 0 }))).toBe(true);
    expect(freshStarted(idle, at("idle", { turns: 0 }))).toBe(true);
    expect(freshStarted(idle, at("idle"))).toBe(false);
    expect(freshStarted(idle, undefined)).toBe(false);
    // `/new` run as a prompt: busy, same session, turns kept.
    expect(freshStarted(idle, at("working"))).toBe(false);
  });

  it("freshStarted: with no baseline session a busy flip is the only sign there is", () => {
    const noSession = hooksPaneOf(program({ state: "idle" }), undefined);
    expect(freshStarted(noSession, at("working", { sessionId: "s2", turns: 0 }))).toBe(true);
    expect(freshStarted(noSession, at("idle", { sessionId: "s2", turns: 0 }))).toBe(true);
    expect(freshStarted(noSession, at("idle", { sessionId: "s2", turns: 1 }))).toBe(false);
    expect(freshStarted(noSession, noSession)).toBe(false);
  });

  it("runInNewSession: a settled run in another session only; a busy flip alone is the old session's", () => {
    expect(runInNewSession(idle, at("idle", { sessionId: "s2", turns: 1 }))).toBe(true);
    expect(runInNewSession(idle, at("working"))).toBe(false);
    expect(runInNewSession(idle, at("idle", { sessionId: "s2", turns: 0 }))).toBe(false);
  });

  it("runInNewSession: with no session known before, a settled turn is not told apart from the old session's: unconfirmed", () => {
    const noSession = hooksPaneOf(program({ state: "idle" }), undefined);
    expect(runInNewSession(noSession, at("idle", { sessionId: "s2", turns: 1 }))).toBe(false);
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
  let muxName: "tmux" | "rex";
  const proc = (pid: number, ppid: number, args: string): ProcessRow => ({
    pid,
    ppid,
    started: 1,
    args,
  });
  const mux = (): MuxBackend => ({
    ...tmuxBackend,
    name: muxName,
    paneProgram: async () => current,
    panePid: async () => pid,
  });
  const agent = (cli: string, command = cli) =>
    insertAgent(db, { name: "w1", workstream: "ws", paneId: "%3", cli, command });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mu-hooks-pane-"));
    db = openDb({ path: join(dir, "mu.db") });
    current = undefined;
    pid = 100;
    muxName = "tmux";
    table = new Map([[100, proc(100, 1, "/usr/local/bin/claude --dangerously-skip-permissions")]]);
    setProcessTableReaderForTests(() => table);
    setMuxForTests(mux());
    setSleepForTests(async () => {});
    resetHooksPaneForTests();
  });
  afterEach(() => {
    setMuxForTests(undefined);
    setProcessTableReaderForTests(null);
    resetHooksPaneForTests();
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

  it("a multiplexer probe that fails is not 'no record': the reason names the mux failure", async () => {
    agent("claude");
    stop("one");
    setMuxForTests({
      ...mux(),
      paneProgram: async () => {
        throw new Error("tmux server unreachable");
      },
    });
    const read = await readHooksPaneResult("%3", null, db);
    expect(read.pane).toBeUndefined();
    expect(read.why).toContain("the multiplexer could not be read");
    expect(read.why).toContain("tmux server unreachable");
    expect(read.why).not.toBe(NO_RECORD);
    // A pane with no record at all is still the plain no-record reason.
    setMuxForTests(mux());
    expect((await readHooksPaneResult("%3", null, db)).why).toBe(NO_RECORD);
  });

  it("running: the record's state with the turn row's session, count and text", async () => {
    agent("claude");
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

  it("with no db given it reads mu's own, read-only; if that cannot be opened the pane is unknown, and says why", async () => {
    agent("claude");
    stop("one");
    current = program({ state: "idle", sinceMs: Date.now() });
    // Under vitest the real default DB is refused: unknown, with the reason, never silent nulls.
    expect(await readHooksPane("%3")).toBeUndefined();
    const failed = await readHooksPaneResult("%3");
    expect(failed.why).toContain("could not be opened");
    // The reason travels with the read it belongs to, into the gate.
    expect(sendGate(failed.pane, Date.now(), STALE, failed.why)).toMatchObject({
      state: "unknown",
      reason: expect.stringContaining("could not be opened"),
    });
    // A readable DB (MU_DB_PATH): one handle, the turn row read.
    await withEnv("MU_DB_PATH", join(dir, "mu.db"), async () => {
      expect(await readHooksPane("%3")).toMatchObject({
        state: "idle",
        runCount: 1,
        sessionId: "s1",
      });
      expect((await readHooksPaneResult("%3")).why).toBeUndefined();
    });
  });

  it("a record-less read says so, and a failed read does not name that cause", async () => {
    current = undefined;
    expect(await readHooksPaneResult("%3", null, db)).toEqual({ pane: undefined, why: NO_RECORD });
  });

  it("the read-only handle reopens when the DB file is replaced or removed under it", async () => {
    agent("claude");
    stop("one");
    current = program({ state: "idle", sinceMs: Date.now() });
    const path = join(dir, "mu.db");
    await withEnv("MU_DB_PATH", path, async () => {
      expect(await readHooksPane("%3")).toMatchObject({ runCount: 1 });
      // Another file at the path (a restored copy with two turns): a new inode, read afresh.
      const other = openDb({ path: join(dir, "other.db") });
      insertAgent(other, { name: "w1", workstream: "ws", paneId: "%3", cli: "claude" });
      recordStop(other, { paneId: "%3", identity: null }, { session_id: "s1" });
      recordStop(other, { paneId: "%3", identity: null }, { session_id: "s1" });
      other.close();
      db.close();
      // The replacement carries its own journal files, not the old file's.
      for (const ext of ["-wal", "-shm"]) rmSync(`${path}${ext}`, { force: true });
      renameSync(join(dir, "other.db"), path);
      expect(await readHooksPane("%3")).toMatchObject({ runCount: 2 });
      // The file gone: not read from the old inode, and the reason is the open's.
      for (const ext of ["", "-wal", "-shm"]) rmSync(`${path}${ext}`, { force: true });
      const gone = await readHooksPaneResult("%3");
      expect(gone.pane).toBeUndefined();
      expect(gone.why).toContain("could not be opened");
    });
    db = openDb({ path: join(dir, "again.db") });
  });

  it("a fast turn between polls: idle -> idle with the count up still confirms", async () => {
    agent("claude");
    stop("one");
    current = program({ state: "idle", sinceMs: Date.now() });
    const before = await readHooksPane("%3", null, db);
    stop("two");
    const done = await pollPane("%3", 0, (p) => runStarted(before, p), null, db);
    expect(done).toMatchObject({ runCount: 2, lastText: "two" });
  });

  describe("D13: the agent's harness is gone from the pane's process tree", () => {
    it("stale working record of a dead harness (kill -9) reads crashed", async () => {
      agent("claude");
      current = program({ state: "working", sinceMs: Date.now() });
      table = new Map(); // the pane's first process is gone
      const pane = await readHooksPane("%3", null, db);
      expect(pane).toMatchObject({ state: "crashed", attention: ["crashed"] });
      expect(sendGate(pane, Date.now(), STALE)).toMatchObject({ ok: false, state: "unknown" });
    });

    it("stale blocked-permission record of a dead harness reads crashed, not blocked", async () => {
      agent("claude");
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

    it("a stale done/idle record is crashed too: a paste would reach the shell", async () => {
      agent("claude");
      table = new Map([[100, proc(100, 1, "-zsh")]]);
      for (const state of ["idle", "done"] as const) {
        current = program({ state, sinceMs: Date.now() });
        expect((await readHooksPane("%3", null, db))?.state).toBe("crashed");
      }
    });

    it("any root: a launcher with the harness below it is alive, one without is not", async () => {
      agent("codex");
      current = program({ state: "idle", sinceMs: Date.now() });
      table = new Map([
        [100, proc(100, 1, "direnv exec . /opt/launcher/run-agent")],
        [101, proc(101, 100, "/opt/codex/bin/codex.real --yolo")],
      ]);
      expect((await readHooksPane("%3", null, db))?.state).not.toBe("crashed");
      table = new Map([[100, proc(100, 1, "mise x -- /opt/launcher/run-agent")]]);
      expect((await readHooksPane("%3", null, db))?.state).toBe("crashed");
    });

    it("a different harness in the tree is not the agent's", async () => {
      agent("codex");
      current = program({ state: "idle", sinceMs: Date.now() });
      table = new Map([
        [100, proc(100, 1, "-bash")],
        [101, proc(101, 100, "/usr/local/bin/claude")],
      ]);
      expect((await readHooksPane("%3", null, db))?.state).toBe("crashed");
      table.set(102, proc(102, 100, "/opt/codex/bin/codex.real"));
      expect((await readHooksPane("%3", null, db))?.state).not.toBe("crashed");
    });

    it("cannot tell: an unrecognised harness, no agent row, no table or no pid trusts the record", async () => {
      current = program({ state: "working", sinceMs: Date.now() });
      table = new Map([[100, proc(100, 1, "-zsh")]]);
      // No agent row on the pane.
      expect((await readHooksPane("%3", null, db))?.state).toBe("working");
      // A cli this build has no harness row for.
      agent("my-private-agent", "my-private-agent --serve");
      expect((await readHooksPane("%3", null, db))?.state).toBe("working");
      db.prepare("UPDATE agents SET cli = 'claude', command = 'claude'").run();
      table = null;
      expect((await readHooksPane("%3", null, db))?.state).toBe("working");
      table = new Map();
      pid = undefined;
      expect((await readHooksPane("%3", null, db))?.state).toBe("working");
    });

    it("Rex is not asked: its own owner-pid filter already dropped a dead writer's record", async () => {
      const blk = "block:00000000-0000-4000-8000-000000000000";
      insertAgent(db, {
        name: "w1",
        workstream: "ws",
        paneId: blk,
        cli: "claude",
        command: "claude",
      });
      muxName = "rex";
      setMuxForTests(mux());
      current = program({ state: "working", sinceMs: Date.now() });
      table = new Map(); // would read as crashed on tmux
      expect((await readHooksPane(blk, null, db))?.state).toBe("working");
    });
  });

  it("a first-prompt harness (codex, muse) idle with no turn row reads 'no session yet', claude a stopped pane", async () => {
    current = program({ state: "idle", sinceMs: Date.now() });
    agent("codex");
    table = new Map([[100, proc(100, 1, "/opt/codex/bin/codex.real")]]);
    expect(await readHooksPane("%3", null, db)).toMatchObject({ state: null, activity: null });
    db.prepare("UPDATE agents SET cli = 'claude', command = 'claude'").run();
    table = new Map([[100, proc(100, 1, "/usr/local/bin/claude")]]);
    expect(await readHooksPane("%3", null, db)).toMatchObject({
      state: "idle",
      activity: "stopped",
    });
    // Once the first turn is recorded, codex is a known pane too.
    db.prepare("UPDATE agents SET cli = 'codex', command = 'codex'").run();
    table = new Map([[100, proc(100, 1, "/opt/codex/bin/codex.real")]]);
    stop("done");
    expect(await readHooksPane("%3", null, db)).toMatchObject({ activity: "stopped", runCount: 1 });
  });
});
