// Tagged actions (slice 4 §1): the action_receipts journal for `delegates
// register`, `task note` and `agent spawn` (taskless and task-bound), the
// request hash, the PID-fenced action lock (staleLockMs 0) and the spawn
// sub-phase recovery. A real unix-socket server stands in for the mu pi
// extension; the mux is the fake tmux harness.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ActionContext } from "../src/action-context.js";
import {
  ActionBusyError,
  ActionConflictError,
  ActionContextInvalidError,
  ActionPendingError,
  actionContextFromFlags,
  actionLockPath,
  readActionReceipt,
  readActionReceiptRow,
  updateActionReceipt,
} from "../src/action-receipts.js";
import { spawnTagged } from "../src/agents/action-spawn.js";
import { getReceipt } from "../src/agents/receipts.js";
import { spawnForTask } from "../src/agents/task-spawn.js";
import {
  getAgent,
  insertAgent,
  resetCommandResolverForTests,
  setCommandResolverForTests,
  spawnAgent,
} from "../src/agents.js";
import { ctlSocketPath } from "../src/ctl/path.js";
import { encode, LineDecoder } from "../src/ctl/protocol.js";
import { type Db, openDb } from "../src/db.js";
import { getDelegateCall, registerDelegateCall } from "../src/delegates.js";
import { listLogs } from "../src/logs.js";
import { addNote, addTask, deleteTask } from "../src/tasks/edit.js";
import { getTask, selectTaskNotes, taskIdFor } from "../src/tasks.js";
import { resetSleep, setSleepForTests } from "../src/tmux.js";
import { ensureWorkstream } from "../src/workstream.js";
import { helloReply, withHello } from "./_ctl-ext.js";
import { installMux, type MuxHarness } from "./_mux.js";
import { runCliWire } from "./_runCli.js";
import { freshMockState, type MockState, mockTmux } from "./_verbs-mock.js";

const ID = "8C2D1F00-AAAA-4BBB-8CCC-000000000001";
const id = ID.toLowerCase();
const ctx = (over: Partial<ActionContext> = {}): ActionContext => ({
  actionId: id,
  initiator: "mural:install-1",
  onBehalfOf: null,
  origin: null,
  ...over,
});

let dir: string;
let dbPath: string;
let db: Db;
let mux: MuxHarness;
let state: MockState;
let servers: Server[];
let requests: Record<string, unknown>[];
let accepted: Set<string>;
let onSend: (req: Record<string, unknown>) => Record<string, unknown> | "close";
let saved: Record<string, string | undefined>;
/** tmux creates the pane but its birth line carries extra output (a hook's): no usable identity. */
let birthNoise: boolean;
/** kill-pane fails: a rollback cannot prove the pane gone. */
let killFails: boolean;

const IDLE = { v: 1, ok: true, state: "idle", since: 1, runs: 7, pending: false };
const sends = () => requests.filter((r) => r.op === "send");
const panes = () => state.panes.size;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-action-"));
  dbPath = join(dir, "mu.db");
  db = openDb({ path: dbPath });
  saved = {
    c: process.env.MU_SPAWN_CTL_MS,
    l: process.env.MU_SPAWN_LIVENESS_MS,
    t: process.env.MU_AGENT_LOCK_TIMEOUT_MS,
  };
  process.env.MU_SPAWN_CTL_MS = "300";
  process.env.MU_SPAWN_LIVENESS_MS = "0";
  setSleepForTests(async () => {});
  setCommandResolverForTests(async (c) => ({ ok: true, binary: c, resolvedPath: `/bin/${c}` }));
  servers = [];
  requests = [];
  accepted = new Set();
  onSend = () => IDLE;
  birthNoise = false;
  killFails = false;
  ensureWorkstream(db, "auth");
  addTask(db, { localId: "t1", workstream: "auth", title: "T", impact: 50, effortDays: 1 });
  state = freshMockState();
  const fake = mockTmux(state).executor;
  mux = installMux("tmux", async (args) => {
    if (killFails && args[0] === "kill-pane") return { stdout: "", stderr: "boom", exitCode: 1 };
    const res = await fake(args);
    if (args[0] === "new-session" || args[0] === "new-window" || args[0] === "split-window") {
      const name = /MU_AGENT_NAME=(\S+)/.exec(args.join(" "))?.[1];
      if (name !== undefined) await serveExtension(ctlSocketPath("auth", name, dir));
      if (birthNoise) return { ...res, stdout: `${res.stdout}hook noise\n` };
    }
    return res;
  });
});

afterEach(async () => {
  mux.restore();
  resetSleep();
  resetCommandResolverForTests();
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  db.close();
  rmSync(dir, { recursive: true, force: true });
  for (const [k, e] of [
    ["c", "MU_SPAWN_CTL_MS"],
    ["l", "MU_SPAWN_LIVENESS_MS"],
    ["t", "MU_AGENT_LOCK_TIMEOUT_MS"],
  ] as const) {
    const v = saved[k];
    if (v === undefined) delete process.env[e];
    else process.env[e] = v;
  }
});

async function serveExtension(path: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  const server = createServer((sock) => {
    const dec = new LineDecoder();
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    sock.on("data", (chunk: string) => {
      for (const line of dec.push(chunk)) {
        const req = JSON.parse(line) as Record<string, unknown>;
        if (req.op !== "hello") requests.push(req);
        let reply: Record<string, unknown> | "close";
        if (req.op === "send") {
          reply = onSend(req);
          if (reply !== "close" && reply.ok === true) accepted.add(String(req.msgId));
        } else if (req.op === "status" && typeof req.msgId === "string") {
          reply = {
            ...IDLE,
            msg: { id: req.msgId, accepted: accepted.has(req.msgId), runs: 7, at: 1 },
          };
        } else reply = IDLE;
        if (reply === "close") {
          sock.destroy();
          continue;
        }
        sock.end(encode(withHello(req, reply, helloReply())));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(path, () => r()));
}

const actionOps = () =>
  listLogs(db, { limit: 500 }).filter((r) => r.actionContext?.actionId === id);

describe("action flags", () => {
  it("canonicalizes the id and origin, keeps the entry id's case", () => {
    expect(
      actionContextFromFlags({
        actionId: ID,
        initiator: "agent:auth/worker-1",
        onBehalfOf: "user:U123",
        actionOrigin: "thread:pi:0A1B2C3D-0000-4000-8000-00000000000F@EntryXY",
      }),
    ).toEqual({
      actionId: id,
      initiator: "agent:auth/worker-1",
      onBehalfOf: "user:U123",
      origin: {
        kind: "thread",
        sessionKey: "pi:0a1b2c3d-0000-4000-8000-00000000000f",
        entryId: "EntryXY",
      },
    });
    expect(actionContextFromFlags({})).toBeUndefined();
  });

  it("refuses an unpaired, malformed or bare-session context", () => {
    const bad = [
      { actionId: ID },
      { initiator: "mural:x" },
      { onBehalfOf: "user:x" },
      { actionId: "nope", initiator: "mural:x" },
      { actionId: ID, initiator: "root" },
      { actionId: ID, initiator: "mural:x", onBehalfOf: "x@y.com" },
      {
        actionId: ID,
        initiator: "mural:x",
        actionOrigin: "thread:pi:0a1b2c3d-0000-4000-8000-00000000000f",
      },
      { actionId: ID, initiator: `mural:${"x".repeat(129)}` },
      { actionId: ID, initiator: "agent:auth" },
    ];
    for (const f of bad) expect(() => actionContextFromFlags(f)).toThrow(ActionContextInvalidError);
  });
});

describe("tagged delegates register", () => {
  const reg = (over: Partial<Parameters<typeof registerDelegateCall>[1]> = {}) =>
    registerDelegateCall(db, {
      callId: "pi:s:1",
      caller: "pi:s",
      workstream: "auth",
      request: { text: "check it" },
      actionContext: ctx(),
      ...over,
    });

  it("commits receipt, call and context-stamped ops together; replays after deletion", () => {
    const first = reg();
    expect(first).toMatchObject({
      replayed: false,
      actionReceipt: { state: "done", verb: "delegate.register" },
    });
    const task = getDelegateCall(db, "pi:s:1")?.task;
    expect(first.actionReceipt.result).toEqual({
      kind: "delegate",
      callId: "pi:s:1",
      task: `auth/${task}`,
    });
    expect(actionOps().length).toBeGreaterThan(0);
    // The call's task is gone: the receipt still answers.
    db.prepare("DELETE FROM delegate_calls").run();
    const again = reg();
    expect(again).toMatchObject({ replayed: true, actionReceipt: first.actionReceipt });
    expect(getDelegateCall(db, "pi:s:1")).toBeUndefined();
  });

  it("same id, other request: conflict, nothing written", () => {
    reg();
    expect(() => reg({ request: { text: "other" } })).toThrow(ActionConflictError);
  });

  it("a new action id cannot take credit for an already-registered call", () => {
    registerDelegateCall(db, {
      callId: "pi:s:1",
      caller: "pi:s",
      workstream: "auth",
      request: { text: "check it" },
    });
    expect(() => reg()).toThrow(ActionConflictError);
    expect(readActionReceipt(db, id)).toBeUndefined();
  });

  it("an untagged call is unchanged and writes no receipt", () => {
    const out = registerDelegateCall(db, {
      callId: "pi:s:2",
      caller: "pi:s",
      workstream: "auth",
      request: { text: "x" },
    });
    expect(out.created).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM action_receipts").get()).toEqual({ n: 0 });
  });
});

describe("tagged task note", () => {
  it("records the HLC of its note put; replays after the task is gone", () => {
    const out = addNote(db, "t1", "hello", {
      workstream: "auth",
      author: "me",
      actionContext: ctx(),
    });
    expect(out.replayed).toBe(false);
    const op = listLogs(db, { limit: 50 }).find((r) => r.intent === "task.note");
    expect(op?.actionContext).toEqual(ctx());
    expect(out.actionReceipt.result).toEqual({ kind: "note", task: "auth/t1", noteOp: op?.hlc });
    deleteTask(db, "t1", "auth");
    const again = addNote(db, "t1", "hello", {
      workstream: "auth",
      author: "me",
      actionContext: ctx(),
    });
    expect(again).toMatchObject({ replayed: true, actionReceipt: out.actionReceipt });
  });

  it("another text under the same id conflicts; a missing task writes no receipt", () => {
    addNote(db, "t1", "hello", { workstream: "auth", author: "me", actionContext: ctx() });
    expect(() =>
      addNote(db, "t1", "other", { workstream: "auth", author: "me", actionContext: ctx() }),
    ).toThrow(ActionConflictError);
    const other = ctx({ actionId: "8c2d1f00-aaaa-4bbb-8ccc-000000000002" });
    expect(() => addNote(db, "nope", "x", { workstream: "auth", actionContext: other })).toThrow();
    expect(readActionReceipt(db, other.actionId)).toBeUndefined();
    expect(selectTaskNotes(db, "t1", { workstream: "auth" }).notes).toHaveLength(1);
  });
});

describe("tagged taskless spawn", () => {
  const spawn = (over: { text?: string; name?: string; nextFree?: boolean } = {}) =>
    spawnTagged(db, {
      spawn: {
        name: over.name ?? "worker-1",
        workstream: "auth",
        ...(over.nextFree ? { nextFree: true } : {}),
        actionContext: ctx(),
      },
      ...(over.text !== undefined ? { text: over.text } : {}),
    });

  it("no prompt: done, not-requested; the agent.spawn event carries the context", async () => {
    const out = await spawn();
    const agent = getAgent(db, "worker-1", "auth");
    expect(out.replayed).toBe(false);
    expect(out.actionReceipt).toMatchObject({
      state: "done",
      phase: null,
      result: {
        kind: "spawn",
        agent: "auth/worker-1",
        agentId: agent?.incarnation,
        delivery: "not-requested",
      },
    });
    expect(actionOps().some((r) => r.intent === "agent.spawn")).toBe(true);
  });

  it("a prompt: sent with the reserved msgId once; a replay spawns and sends nothing", async () => {
    const out = await spawn({ text: "go" });
    expect(out.actionReceipt).toMatchObject({ state: "done", result: { delivery: "sent" } });
    expect(sends()).toHaveLength(1);
    expect(sends()[0]?.msgId).toBe(readActionReceiptRow(db, id)?.msgId);
    const again = await spawn({ text: "go" });
    expect(again).toMatchObject({ replayed: true, actionReceipt: out.actionReceipt });
    expect({ panes: panes(), sends: sends().length }).toEqual({ panes: 1, sends: 1 });
  });

  it("--next-free: the receipt names the allocated name; replay after the agent is gone", async () => {
    insertAgent(db, { name: "worker-1", workstream: "auth", paneId: "%99" });
    const out = await spawn({ nextFree: true });
    expect(out.actionReceipt.result).toMatchObject({ agent: "auth/worker-2" });
    db.prepare("DELETE FROM agents WHERE name = 'worker-2'").run();
    expect(await spawn({ nextFree: true })).toMatchObject({ replayed: true });
  });

  it("same id, other request: conflict before any effect", async () => {
    await spawn({ text: "go" });
    await expect(spawn({ text: "other" })).rejects.toBeInstanceOf(ActionConflictError);
    expect(panes()).toBe(1);
  });

  it("failed (a definite refusal, rolled back): a same-hash retry runs again with a fresh msgId", async () => {
    onSend = () => ({ v: 1, ok: false, error: "busy", busy: true, state: "running" });
    await expect(spawn({ text: "go" })).rejects.toThrow();
    const failed = readActionReceiptRow(db, id);
    expect(failed).toMatchObject({ state: "failed" });
    expect(getAgent(db, "worker-1", "auth")).toBeUndefined();
    onSend = () => IDLE;
    const out = await spawn({ text: "go" });
    expect(out.actionReceipt).toMatchObject({ state: "done", result: { delivery: "sent" } });
    expect(readActionReceiptRow(db, id)?.msgId).not.toBe(failed?.msgId);
  });

  it("unknown (the write went silent): frozen, never resent nor respawned", async () => {
    onSend = () => "close";
    const out = await spawn({ text: "go" });
    expect(out.actionReceipt.state).toBe("unknown");
    const before = { panes: panes(), sends: sends().length };
    const again = await spawn({ text: "go" });
    expect(again.actionReceipt.state).toBe("unknown");
    expect(again.replayed).toBe(true);
    expect({ panes: panes(), sends: sends().length }).toEqual(before);
  });

  it("pending/sending (a dead creator): probes the saved msgId; accepted finishes it", async () => {
    const out = await spawn({ text: "go" });
    // Rewind to the crash point after the write: the extension remembers the id.
    updateActionReceipt(db, id, { state: "pending", phase: "sending", result: null });
    const again = await spawn({ text: "go" });
    expect(again.actionReceipt).toMatchObject({ state: "done", result: { delivery: "sent" } });
    expect(sends()).toHaveLength(1);
    expect(out.actionReceipt.result).toEqual(again.actionReceipt.result);
  });

  it("pending/sending with no acceptance on record: unknown, nothing resent", async () => {
    await spawn({ text: "go" });
    accepted.clear();
    updateActionReceipt(db, id, { state: "pending", phase: "sending", result: null });
    const again = await spawn({ text: "go" });
    expect(again.actionReceipt.state).toBe("unknown");
    expect(sends()).toHaveLength(1);
  });

  it("pending/reserved (died before creation): reset and run", async () => {
    await spawn({ text: "go" });
    // Simulate a creator that reserved and died: no agent, no pane of its own.
    db.prepare("DELETE FROM agents").run();
    state.panes.clear();
    updateActionReceipt(db, id, {
      state: "pending",
      phase: "reserved",
      result: null,
      agentId: null,
      paneId: null,
    });
    requests = [];
    const again = await spawn({ text: "go" });
    expect(again.actionReceipt).toMatchObject({ state: "done", result: { delivery: "sent" } });
    expect(sends()).toHaveLength(1);
  });

  it("pending/spawned with its owned pane (before sending): cleaned up and reset", async () => {
    await spawn();
    const row = readActionReceiptRow(db, id);
    updateActionReceipt(db, id, { state: "pending", phase: "spawned", result: null });
    const again = await spawn();
    expect(again.actionReceipt).toMatchObject({ state: "done" });
    const agent = getAgent(db, "worker-1", "auth");
    expect(agent?.incarnation).not.toBe(row?.agentId);
    expect(panes()).toBe(1);
  });

  it("pending/spawned with no reported identity: pending with recovery detail, nothing done", async () => {
    await spawn();
    updateActionReceipt(db, id, {
      state: "pending",
      phase: "spawned",
      result: null,
      agentId: null,
      paneId: null,
    });
    await expect(spawn()).rejects.toBeInstanceOf(ActionPendingError);
    expect(panes()).toBe(1);
  });

  it("a pane made with an unusable birth line: unknown, never failed; a retry makes no second pane", async () => {
    birthNoise = true;
    await expect(spawn({ nextFree: true })).rejects.toThrow(/creation is uncertain/);
    expect(panes()).toBe(1);
    expect(readActionReceiptRow(db, id)?.state).toBe("unknown");
    birthNoise = false;
    const again = await spawn({ nextFree: true });
    expect(again).toMatchObject({ replayed: true, actionReceipt: { state: "unknown" } });
    expect(panes()).toBe(1);
  });

  it("a refusal before any pane is asked for: failed, and a retry runs", async () => {
    insertAgent(db, { name: "worker-1", workstream: "auth", paneId: "%99" });
    await expect(spawn()).rejects.toThrow();
    expect(readActionReceiptRow(db, id)?.state).toBe("failed");
    db.prepare("DELETE FROM agents").run();
    expect((await spawn()).actionReceipt.state).toBe("done");
  });

  it("an unsent prompt whose pane survives the rollback: pending, a retry sends nothing new", async () => {
    onSend = () => ({ v: 1, ok: false, error: "busy", busy: true, state: "running" });
    killFails = true;
    await expect(spawn({ text: "go", nextFree: true })).rejects.toBeInstanceOf(ActionPendingError);
    expect(readActionReceiptRow(db, id)?.state).toBe("pending");
    onSend = () => IDLE;
    await expect(spawn({ text: "go", nextFree: true })).rejects.toBeInstanceOf(ActionPendingError);
    expect(panes()).toBe(1);
  });
});

describe("the public SDK honours actionContext", () => {
  it("spawnAgent journals the action: a same-id retry replays, one pane", async () => {
    const opts = { name: "worker-1", workstream: "auth", nextFree: true, actionContext: ctx() };
    const first = await spawnAgent(db, opts);
    expect(first).toMatchObject({ name: "worker-1", actionReceipt: { state: "done" } });
    const again = await spawnAgent(db, opts);
    expect(again).toMatchObject({ name: "worker-1", replayed: true });
    expect(again.incarnation).toBe(first.incarnation);
    expect(panes()).toBe(1);
    expect(readActionReceipt(db, id)?.verb).toBe("agent.spawn");
  });

  it("spawnForTask runs as the tagged task-bound spawn: once, then a replay", async () => {
    const req = {
      task: "t1",
      text: "do it",
      spawn: { name: "worker-1", workstream: "auth", nextFree: true, actionContext: ctx() },
    };
    const first = await spawnForTask(db, req);
    expect(first).toMatchObject({ state: "sent", actionReceipt: { state: "done" } });
    const again = await spawnForTask(db, req);
    expect(again).toMatchObject({ state: "sent", replay: true, actionReceipt: { state: "done" } });
    expect({ panes: panes(), sends: sends().length }).toEqual({ panes: 1, sends: 1 });
  });
});

describe("the action lock", () => {
  const holdLock = (pid: number, ageMs = 0): void => {
    const path = actionLockPath(db, id);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "meta.json"), JSON.stringify({ pid, label: "x", token: "tok" }));
    const t = new Date(Date.now() - ageMs);
    utimesSync(path, t, t);
  };

  it("a dead holder is reclaimed at once (staleLockMs 0), not after 30 s", async () => {
    process.env.MU_AGENT_LOCK_TIMEOUT_MS = "300";
    holdLock(2 ** 22 + 12345, 5);
    const out = await spawnTagged(db, {
      spawn: { name: "worker-1", workstream: "auth", actionContext: ctx() },
    });
    expect(out.actionReceipt.state).toBe("done");
  });

  it("a symlink to the DB file (or its directory) contends on the same lock", () => {
    const other = mkdtempSync(join(tmpdir(), "mu-action-link-"));
    try {
      symlinkSync(dbPath, join(other, "linked.db"));
      symlinkSync(dir, join(other, "dir"));
      const via = (name: string) => ({ name, memory: false }) as unknown as Db;
      const lock = actionLockPath(db, id);
      expect(actionLockPath(via(join(other, "linked.db")), id)).toBe(lock);
      expect(actionLockPath(via(join(other, "dir", "mu.db")), id)).toBe(lock);
      // A DB file not created yet: its directory is canonical.
      expect(actionLockPath(via(join(other, "dir", "new.db")), id)).toBe(
        actionLockPath(via(join(dir, "new.db")), id),
      );
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("a live holder is never evicted: busy, no effects", async () => {
    process.env.MU_AGENT_LOCK_TIMEOUT_MS = "100";
    holdLock(process.pid, 60_000);
    await expect(
      spawnTagged(db, { spawn: { name: "worker-1", workstream: "auth", actionContext: ctx() } }),
    ).rejects.toBeInstanceOf(ActionBusyError);
    expect(panes()).toBe(0);
    expect(readActionReceipt(db, id)).toBeUndefined();
  });
});

describe("tagged task-bound spawn", () => {
  const spawn = (text = "do the thing") =>
    spawnTagged(db, {
      task: "t1",
      text,
      spawn: { name: "worker-1", workstream: "auth", actionContext: ctx() },
    });

  it("claims, sends once and finishes the receipt; claim and brief carry the context", async () => {
    const out = await spawn();
    const agent = getAgent(db, "worker-1", "auth");
    expect(out.actionReceipt).toMatchObject({
      verb: "agent.spawn",
      target: "auth/worker-1",
      state: "done",
      result: {
        kind: "spawn",
        agent: "auth/worker-1",
        agentId: agent?.incarnation,
        delivery: "sent",
      },
    });
    expect(getTask(db, "t1", "auth")?.ownerId).toBe(agent?.incarnation);
    const intents = actionOps().map((r) => r.intent);
    expect(intents).toContain("task.claim");
    expect(intents).toContain("task.note");
    // No manual attempt was written: the manual namespace stays free.
    expect(
      db
        .prepare("SELECT COUNT(*) AS n FROM spawn_receipts WHERE attempt_key LIKE 'manual:%'")
        .get(),
    ).toEqual({ n: 0 });
    const again = await spawn();
    expect(again).toMatchObject({ replayed: true, actionReceipt: out.actionReceipt });
    expect(sends()).toHaveLength(1);
  });

  it("a done receipt replays after the task and agent are gone", async () => {
    const out = await spawn();
    db.prepare("DELETE FROM agents").run();
    deleteTask(db, "t1", "auth");
    expect(await spawn()).toMatchObject({ replayed: true, actionReceipt: out.actionReceipt });
  });

  it("another text: conflict", async () => {
    await spawn();
    await expect(spawn("other")).rejects.toBeInstanceOf(ActionConflictError);
  });

  const attempt = () => getReceipt(db, taskIdFor(db, "t1", "auth") ?? -1, `action:${id}`);

  it("journals sending and the msgId on the action receipt before the write", async () => {
    let during: { phase: string | null; msgId: string | null } | undefined;
    onSend = (req) => {
      const row = readActionReceiptRow(db, id);
      during = { phase: row?.phase ?? null, msgId: row?.msgId ?? null };
      return during.msgId === req.msgId ? IDLE : { v: 1, ok: false, error: "not journaled" };
    };
    await spawn();
    expect(during).toEqual({ phase: "sending", msgId: attempt()?.msgId });
  });

  it("an unsent prompt whose pane survives the rollback is never failed; a retry spawns no second worker", async () => {
    onSend = () => ({ v: 1, ok: false, error: "busy", busy: true, state: "running" });
    killFails = true;
    const tagged = () =>
      spawnTagged(db, {
        task: "t1",
        text: "do the thing",
        spawn: { name: "worker-1", workstream: "auth", nextFree: true, actionContext: ctx() },
      });
    await tagged().catch(() => undefined);
    expect(readActionReceipt(db, id)?.state).not.toBe("failed");
    expect(attempt()?.state).not.toBe("failed");
    expect(panes()).toBe(1);
    onSend = () => IDLE;
    killFails = false;
    await tagged().catch(() => undefined);
    expect(panes()).toBe(1);
    expect(getAgent(db, "worker-2", "auth")).toBeUndefined();
  });

  it("a pane made with an unusable birth line: never failed; a retry spawns no second worker", async () => {
    birthNoise = true;
    const tagged = () =>
      spawnTagged(db, {
        task: "t1",
        text: "do the thing",
        spawn: { name: "worker-1", workstream: "auth", nextFree: true, actionContext: ctx() },
      });
    await expect(tagged()).rejects.toThrow(/creation is uncertain/);
    expect(readActionReceipt(db, id)?.state).toBe("unknown");
    expect(panes()).toBe(1);
    birthNoise = false;
    expect((await tagged()).actionReceipt.state).toBe("unknown");
    expect(panes()).toBe(1);
    // The manual namespace's own fence: the attempt is never reused while its pane may exist.
    expect(attempt()?.state).not.toBe("failed");
  });

  it("a recovery reconciles an accepted msgId before it compares the implicit brief", async () => {
    let brief = "brief one";
    const tagged = () =>
      spawnTagged(db, {
        task: "t1",
        brief: () => ({ text: brief, generated: false }),
        spawn: { name: "worker-1", workstream: "auth", actionContext: ctx() },
      });
    await tagged();
    // Rewind to a crash after the write: the extension remembers the id.
    updateActionReceipt(db, id, { state: "pending", phase: "sending", result: null });
    db.prepare("UPDATE spawn_receipts SET state = 'sending' WHERE attempt_key = ?").run(
      `action:${id}`,
    );
    brief = "brief two";
    const again = await tagged();
    expect(again.actionReceipt).toMatchObject({ state: "done", result: { delivery: "sent" } });
    expect(sends()).toHaveLength(1);
  });

  it("failed (unsent, rolled back) retries under the same id; unknown never resends", async () => {
    onSend = () => ({ v: 1, ok: false, error: "busy", busy: true, state: "running" });
    await expect(spawn()).rejects.toThrow();
    expect(readActionReceipt(db, id)?.state).toBe("failed");
    expect(getTask(db, "t1", "auth")?.ownerId).toBeNull();
    onSend = () => "close";
    const out = await spawn();
    expect(out.actionReceipt.state).toBe("unknown");
    const n = sends().length;
    const again = await spawn();
    expect(again.actionReceipt.state).toBe("unknown");
    expect(sends()).toHaveLength(n);
  });
});

describe("CLI", () => {
  it("action flags: unpaired or with --attempt is a usage error (exit 2)", async () => {
    db.close();
    const a = await runCliWire(
      ["task", "note", "t1", "x", "-w", "auth", "--action-id", ID],
      dbPath,
    );
    expect(a.exitCode).toBe(2);
    const b = await runCliWire(
      [
        "agent",
        "spawn",
        "w",
        "-w",
        "auth",
        "--task",
        "t1",
        "--attempt",
        "k",
        "--action-id",
        ID,
        "--initiator",
        "mural:x",
      ],
      dbPath,
    );
    expect(b.exitCode).toBe(2);
    db = openDb({ path: dbPath });
  });

  it("tagged task note: a ref/-w conflict is a usage error, nothing written", async () => {
    ensureWorkstream(db, "beta");
    db.close();
    const r = await runCliWire(
      ["task", "note", "auth/t1", "x", "-w", "beta", "--action-id", ID, "--initiator", "user:u1"],
      dbPath,
    );
    expect(r.exitCode).toBe(2);
    db = openDb({ path: dbPath });
    expect(readActionReceipt(db, id)).toBeUndefined();
    expect(selectTaskNotes(db, "t1", { workstream: "auth" }).notes).toHaveLength(0);
  });

  it("tagged task note: an omitted --kind and --kind note are different requests", async () => {
    db.close();
    const args = [
      "task",
      "note",
      "t1",
      "x",
      "-w",
      "auth",
      "--action-id",
      ID,
      "--initiator",
      "user:u1",
    ];
    expect((await runCliWire(args, dbPath)).exitCode).toBeNull();
    expect((await runCliWire([...args, "--kind", "note"], dbPath)).exitCode).toBe(4);
    db = openDb({ path: dbPath });
  });

  it("task note --json exposes actionReceipt and replayed", async () => {
    db.close();
    const args = [
      "task",
      "note",
      "t1",
      "hi",
      "-w",
      "auth",
      "--action-id",
      ID,
      "--initiator",
      "user:u1",
      "--json",
    ];
    const first = await runCliWire(args, dbPath);
    expect(first.exitCode).toBeNull();
    const doc = JSON.parse(first.stdout) as {
      data: { actionReceipt: { state: string }; replayed: boolean };
    };
    expect(doc.data).toMatchObject({ actionReceipt: { state: "done" }, replayed: false });
    const again = JSON.parse((await runCliWire(args, dbPath)).stdout) as typeof doc;
    expect(again.data.replayed).toBe(true);
    db = openDb({ path: dbPath });
    expect(selectTaskNotes(db, "t1", { workstream: "auth" }).notes).toHaveLength(1);
  });

  it("delegates register --json exposes actionReceipt; a conflict exits 4", async () => {
    db.close();
    const args = (text: string) => [
      "delegates",
      "register",
      "pi:s:9",
      "--caller",
      "pi:s",
      "-w",
      "auth",
      "--text",
      text,
      "--action-id",
      ID,
      "--initiator",
      "mural:x",
      "--json",
    ];
    const first = await runCliWire(args("a"), dbPath);
    expect(first.exitCode).toBeNull();
    expect(JSON.parse(first.stdout).data).toMatchObject({
      actionReceipt: { state: "done" },
      replayed: false,
    });
    const conflict = await runCliWire(args("b"), dbPath);
    expect(conflict.exitCode).toBe(4);
    db = openDb({ path: dbPath });
  });
});
