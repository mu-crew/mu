// The `hooks` channel's interrupt, abort, fresh, settle and last text (spec
// D4, U9), against a fake hook harness (test/_fake-harness.ts) that sets pane %3's
// OSC 7501 record and writes its Stop rows, and answers the keys mu types into it
// as the harness would: Escape on a working turn takes its record to idle (or,
// for a harness that ignores it, does nothing); claude's `/clear` starts its new
// session at once, codex's `/new` on the first prompt.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentKey,
  resetAgentStateCacheForTests,
  setMurmurRunnerForTests,
} from "../src/agent-state.js";
import {
  AgentAbortTimeoutError,
  AgentRestartedError,
  AgentSendGateError,
} from "../src/agents/errors.js";
import { recordSend } from "../src/agents/transport.js";
import type { AgentRow } from "../src/agents.js";
import { readHooksPane } from "../src/channels/hooks-pane.js";
import { REMOTE_HOOKS_UNSUPPORTED } from "../src/channels/hooks-remote.js";
import {
  channelTarget,
  type DeliveryTarget,
  deliver,
  hooksChannel,
  hooksRunBaseline,
} from "../src/channels/index.js";
import { type Db, openDb } from "../src/db.js";
import { setMuxForTests, tmuxBackend } from "../src/mux.js";
import { resetSleep, resetTmuxExecutor, setSleepForTests, setTmuxExecutor } from "../src/tmux.js";
import { ctlAgentHooks } from "../src/wait-ctl.js";
import { insertTestAgent as insertAgent } from "./_agent-pane.js";
import { withEnv } from "./_env.js";
import { type FakeHarness, fakeHarness } from "./_fake-harness.js";
import { rmFixtureDir } from "./_fs.js";
import { withServerIdentity } from "./_verbs-mock.js";

const WS = "hv";
const SESSION = "sess-1";
let dir: string;
let db: Db;
let fake: FakeHarness;
/** Whether tmux still has pane %3 (a watch asks every few seconds). */
let paneLive: boolean;

/** tmux's `display-message -p -t %3 <format>`: the pane's fields, or "can't find pane". */
function displayMessage(args: readonly string[]) {
  if (!paneLive) return { stdout: "", stderr: "can't find pane: %3", exitCode: 1 };
  const format = args.at(-1) ?? "";
  const stdout = format
    .replace("#{pane_id}", "%3")
    .replace("#{pane_dead}", "0")
    .replace(/#\{[^}]+\}/g, "");
  return { stdout: `${stdout}\n`, stderr: "", exitCode: 0 };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mhv-"));
  db = openDb({ path: join(dir, "mu.db") });
  fake = fakeHarness(dir, "%3", SESSION, db);
  setMuxForTests(tmuxBackend);
  paneLive = true;
  setTmuxExecutor(
    withServerIdentity(
      async (args) =>
        fake.tmux(args) ??
        (args[0] === "display-message"
          ? displayMessage(args)
          : {
              stdout: args[0] === "list-panes" ? `%3|${fake.option()}|2000\n` : "",
              stderr: "",
              exitCode: 0,
            }),
    ),
  );
  setMurmurRunnerForTests(async () => null);
  setSleepForTests(async () => {});
  resetAgentStateCacheForTests();
});
afterEach(() => {
  resetSleep();
  resetTmuxExecutor();
  setMuxForTests(undefined);
  setMurmurRunnerForTests(null);
  resetAgentStateCacheForTests();
  try {
    db.close();
  } catch {}
  rmFixtureDir(dir);
});

/** A live `hooks` agent of `cli` on %3: started, three turns settled ("run 3" last), idle. */
function live(cli: "claude" | "codex" | "cursor-agent"): DeliveryTarget {
  const agent: AgentRow = insertAgent(db, {
    name: cli,
    workstream: WS,
    paneId: "%3",
    cli,
    channel: "hooks",
  });
  fake.freshCommand = cli === "claude" ? "/clear" : cli === "codex" ? "/new" : "/new-chat";
  fake.freshMode = cli === "claude" ? "immediate" : "first-prompt";
  fake.onEscape = "event";
  fake.emit("session_start", { source: "startup" });
  for (let i = 1; i <= 3; i++) {
    fake.emit("prompt_submitted");
    fake.emit("turn_stopped", { text: `run ${i}` });
  }
  return channelTarget(db, agent);
}

/** The keys and paste steps mu sent the pane, in order. */
const typed = () =>
  fake.calls.map((c) =>
    [c[0], ...c.filter((a) => a === "C-u" || a === "Enter" || a === "Escape")].join(" "),
  );
const pastes = () => fake.calls.filter((c) => c[0] === "paste-buffer").length;

/** Run `fn` with `key` set, and return what it returned. */
async function underEnv<T>(key: string, value: string, fn: () => Promise<T>): Promise<T> {
  let out: { v: T } | undefined;
  await withEnv(key, value, async () => {
    out = { v: await fn() };
  });
  if (out === undefined) throw new Error("unreachable");
  return out.v;
}

describe("interrupt on hooks", () => {
  it("claude: Escape, its record leaves working, then the text is sent and confirmed", async () => {
    const t = live("claude");
    fake.emit("prompt_submitted");
    const r = await hooksChannel.interrupt(t, "go on", { timeoutMs: 1000 });
    expect(r).toEqual({
      transport: "hooks",
      wasBusy: true,
      pending: false,
      stopped: "confirmed",
      runs: 3,
      incarnation: SESSION,
      ack: "confirmed",
      runCount: 3,
      sessionId: SESSION,
    });
    expect(typed()).toEqual([
      "send-keys Escape",
      "send-keys C-u",
      "set-buffer",
      "paste-buffer",
      "send-keys Enter",
    ]);
    expect(fake.submitted).toEqual(["go on"]);
  });

  it("the Escape only closed an overlay: the turn runs on, AgentAbortTimeoutError, the text never sent", async () => {
    const t = live("claude");
    fake.emit("prompt_submitted");
    fake.onEscape = "overlay";
    const err = await hooksChannel
      .interrupt(t, "go on", { timeoutMs: 300 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentAbortTimeoutError);
    expect(typed()).toEqual(["send-keys Escape"]);
    expect(fake.submitted).toEqual([]);
  });

  it("the interrupted turn confirmed but the paste got no ack: unknown, and not resent", async () => {
    const t = live("claude");
    fake.emit("prompt_submitted");
    fake.acks = false;
    const r = await underEnv("MU_SEND_ACK_MS", "200", () =>
      hooksChannel.interrupt(t, "go on", { timeoutMs: 1000 }),
    );
    expect(r).toMatchObject({ wasBusy: true, stopped: "confirmed", ack: "unknown" });
    // No fence from an unconfirmed paste: a wait must not count from a guess.
    expect(r.runs).toBeUndefined();
    expect(pastes()).toBe(1);
  });

  it("codex: the same, and nothing of mu's is written", async () => {
    const t = live("codex");
    fake.emit("prompt_submitted");
    const r = await hooksChannel.interrupt(t, "go on", { timeoutMs: 1000 });
    expect(r).toMatchObject({ wasBusy: true, stopped: "confirmed", ack: "confirmed", runCount: 3 });
  });

  it("a harness that ignores Escape: AgentAbortTimeoutError, the text never sent", async () => {
    const t = live("codex");
    fake.emit("prompt_submitted");
    fake.onEscape = "silent";
    const err = await hooksChannel
      .interrupt(t, "go on", { timeoutMs: 500 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentAbortTimeoutError);
    expect(typed()).toEqual(["send-keys Escape"]);
    expect(fake.submitted).toEqual([]);
  });

  it("a blocked agent: Escape declines the dialog and the harness going idle confirms it", async () => {
    const t = live("codex");
    fake.emit("prompt_submitted");
    fake.emit("permission_requested", { message: "Bash" });
    const r = await hooksChannel.interrupt(t, "do this instead", { timeoutMs: 1000 });
    expect(r).toMatchObject({ wasBusy: true, stopped: "confirmed", ack: "confirmed" });
    expect(fake.submitted).toEqual(["do this instead"]);
  });

  it("a pane with no record is refused before any key", async () => {
    const t = live("codex");
    fake.onRead = () => true;
    await expect(hooksChannel.interrupt(t, "x", { timeoutMs: 100 })).rejects.toMatchObject({
      name: "AgentSendGateError",
      state: "unknown",
    });
    expect(fake.calls).toEqual([]);
  });
});

describe("abort on hooks", () => {
  it("Escape, confirmed by the record leaving working; onAbort runs once; nothing pasted", async () => {
    const t = live("codex");
    fake.emit("prompt_submitted");
    let aborts = 0;
    const r = await hooksChannel.abort(t, {
      timeoutMs: 1000,
      onAbort: async (o) => {
        aborts += 1;
        expect(o).toEqual({ before: "busy", pending: false });
      },
    });
    expect(r).toEqual({
      before: "busy",
      after: "idle",
      settled: true,
      aborted: true,
      pending: false,
      stopped: "confirmed",
    });
    expect(aborts).toBe(1);
    expect(pastes()).toBe(0);
  });

  it("an Escape the harness ignores: AgentAbortTimeoutError, the pane still working, mu wrote nothing", async () => {
    const t = live("claude");
    fake.emit("prompt_submitted");
    fake.onEscape = "silent";
    await expect(hooksChannel.abort(t, { timeoutMs: 300 })).rejects.toBeInstanceOf(
      AgentAbortTimeoutError,
    );
    expect((await readHooksPane("%3", null, db))?.state).toBe("working");
  });
});

/** The fresh session's first turn settles after mu's paste: its Stop names the new session. */
function settleFreshTurn(): void {
  fake.onRead = () => {
    if (fake.submitted.includes("start over") && fake.record()?.state === "working") {
      fake.emit("turn_stopped", { text: "fresh" });
    }
    return undefined;
  };
}

describe("a remote hooks worker has no state read until the remote design (u6)", () => {
  it("its batched state read and its baseline report REMOTE_HOOKS_UNSUPPORTED, never its local ssh pane", async () => {
    live("claude");
    const readTurns = hooksChannel.readTurns;
    if (readTurns === "base") throw new Error("hooks reads its own turns");
    const ref = {
      name: "claude",
      workstreamName: WS,
      paneId: "%3",
      cli: "claude",
      channel: "hooks" as const,
      host: "dev",
    };
    const got = (await readTurns([ref], { db })).get(agentKey(ref));
    expect(got).toMatchObject({ state: "unknown", unanswered: true });
    expect(got?.reason).toContain(REMOTE_HOOKS_UNSUPPORTED);
    // A local row on the same pane reads normally.
    const local = (await readTurns([{ ...ref, host: null }], { db })).get(agentKey(ref));
    expect(local?.state).not.toBe("unknown");
  });
});

describe("a first-prompt harness whose first turn was interrupted", () => {
  it("codex: abort leaves it stopped, the next send is accepted, and its next turn settles a wait", async () => {
    const agent: AgentRow = insertAgent(db, {
      name: "codex",
      workstream: WS,
      paneId: "%3",
      cli: "codex",
      channel: "hooks",
    });
    const t = channelTarget(db, agent);
    // Idle with no turn row: before mu's first prompt, "no session yet".
    fake.beforeFirstPrompt();
    expect((await readHooksPane("%3", null, db))?.activity).toBeNull();
    const first = await deliver(t, "first", { firstPrompt: true });
    expect(first.ack).toBe("confirmed");
    recordSend(db, agent, "plain", 5, { ack: "confirmed", runs: 0 });
    expect(fake.record()?.state).toBe("working");
    // The interrupted first turn records no Stop: the record goes idle, with no turn row.
    const aborted = await hooksChannel.abort(t, { timeoutMs: 1000 });
    expect(aborted).toMatchObject({ aborted: true, stopped: "confirmed" });
    // After mu's first send that is an idle pane, never "no session yet".
    expect(await readHooksPane("%3", null, db)).toMatchObject({
      activity: "stopped",
      runCount: null,
    });
    // The next plain send is accepted without --force, and a wait settles on its turn.
    const second = await deliver(t, "second", {});
    expect(second.ack).toBe("confirmed");
    const w = await hooksChannel.watch(t, new AbortController().signal, { afterRuns: 0 });
    fake.emit("turn_stopped", { text: "answered" });
    expect(await w?.settled).toMatchObject({ settled: true, runs: 1, lastText: "answered" });
  });
});

describe("the first-prompt exemption counts a confirmed send of any mode", () => {
  it("codex: an unconfirmed first send, then a confirmed interrupt (its ack ends the field list): an idle pane is stopped, not 'no session yet'", async () => {
    const agent: AgentRow = insertAgent(db, {
      name: "codex",
      workstream: WS,
      paneId: "%3",
      cli: "codex",
      channel: "hooks",
    });
    fake.beforeFirstPrompt();
    recordSend(db, agent, "plain", 5, { ack: "unknown", runs: 0 });
    expect((await readHooksPane("%3", null, db))?.activity).toBeNull();
    // `agent send codex (mode=interrupt ack=confirmed, 5 bytes)`: no trailing space after the ack.
    recordSend(db, agent, "interrupt", 5, { ack: "confirmed" });
    expect(await readHooksPane("%3", null, db)).toMatchObject({ activity: "stopped" });
  });
});

describe("a send whose turn settled in another session before the first poll", () => {
  it("counts the wait's baseline from zero in the new session, not from the old session's turns", async () => {
    const t = live("claude");
    // The user typed /new: the harness is in a new session, and the pointer's turn settled.
    fake.onSubmit = () => {
      fake.emit("session_start", { source: "clear", session_id: "sess-new" });
      fake.emit("prompt_submitted", { session_id: "sess-new" });
      fake.emit("turn_stopped", { session_id: "sess-new", text: "done" });
    };
    const sent = await deliver(t, "work", {});
    expect(sent).toMatchObject({ ack: "confirmed", sessionId: "sess-new", runCount: 1 });
    // Three turns settled in the old session at the gate: not this session's baseline.
    expect(sent.runsBefore).toBe(0);
    const base = hooksRunBaseline(sent);
    expect(base).toEqual({ runs: 0, incarnation: "sess-new" });
    // The wait from that baseline settles on the turn already over.
    const done = await hooksChannel.lastRun(t, { afterRuns: 0, inc: "sess-new", ms: 100 });
    expect(done).toMatchObject({ settled: true, runs: 1, lastText: "done" });
  });
});

describe("fresh on hooks", () => {
  it("claude: /clear, then the text, confirmed by a settled turn in the new session", async () => {
    const t = live("claude");
    settleFreshTurn();
    const sent = await deliver(t, "start over", { fresh: true });
    expect(sent).toEqual({
      transport: "hooks",
      ack: "confirmed",
      runCount: 1,
      sessionId: `${SESSION}-2`,
      runsBefore: 0,
    });
    expect(fake.submitted).toEqual(["/clear", "start over"]);
  });

  it("claude: no new session after /clear: the text follows and is unknown, never confirmed or resent", async () => {
    const t = live("claude");
    fake.freshMode = "ignored";
    const warnings: string[] = [];
    const sent = await underEnv("MU_SEND_ACK_MS", "200", () =>
      deliver(t, "start over", { fresh: true, onUndelivered: (w) => warnings.push(w.message) }),
    );
    expect(sent).toMatchObject({ transport: "hooks", ack: "unknown" });
    expect(warnings).toHaveLength(1);
    expect(fake.submitted).toEqual(["/clear", "start over"]);
  });

  it("codex ignored /new: its run in the old session never confirms the fresh send", async () => {
    const t = live("codex");
    fake.freshMode = "ignored";
    // The text runs, and settles, in the old session.
    settleFreshTurn();
    const warnings: string[] = [];
    const sent = await underEnv("MU_SEND_ACK_MS", "200", () =>
      deliver(t, "start over", { fresh: true, onUndelivered: (w) => warnings.push(w.message) }),
    );
    expect(sent).toMatchObject({ transport: "hooks", ack: "unknown" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("old session");
    expect(fake.submitted).toEqual(["/new", "start over"]);
  });

  it("a running agent is refused without --force; --force stops the turn first", async () => {
    const t = live("codex");
    fake.emit("prompt_submitted");
    await expect(deliver(t, "start over", { fresh: true })).rejects.toBeInstanceOf(
      AgentSendGateError,
    );
    expect(fake.calls).toEqual([]);
    settleFreshTurn();
    const sent = await deliver(t, "start over", { fresh: true, force: true });
    expect(sent).toMatchObject({ ack: "confirmed", sessionId: `${SESSION}-2` });
    expect(typed()[0]).toBe("send-keys Escape");
    expect(fake.submitted).toEqual(["/new", "start over"]);
  });
});

describe("settle and last text on hooks", () => {
  const signal = () => new AbortController().signal;

  it("settle returns the turn's last text, its settled count and session", async () => {
    const t = live("codex");
    const w = await hooksChannel.watch(t, signal(), { afterRuns: 3 });
    expect(w?.initial.status).toBe("busy");
    fake.emit("prompt_submitted");
    fake.emit("turn_stopped", { text: "done\nCLOSE: T1" });
    expect(await w?.settled).toMatchObject({
      settled: true,
      status: "needs_input",
      source: "osc",
      runs: 4,
      incarnation: SESSION,
      lastText: "done\nCLOSE: T1",
    });
  });

  it("a running agent's baseline counts only settled turns, so its current turn's end is caught", async () => {
    const t = live("codex");
    fake.emit("prompt_submitted");
    expect(await hooksChannel.baseline(t)).toEqual({ runs: 3, incarnation: SESSION });
    const w = await hooksChannel.watch(t, signal(), {});
    expect(w?.afterRuns).toBe(3);
    fake.emit("turn_stopped", { text: "run 4" });
    expect(await w?.settled).toMatchObject({ settled: true, runs: 4, lastText: "run 4" });
  });

  it("an interrupted turn records no Stop: the watch does not settle on it, and the next turn's text is its own", async () => {
    const t = live("codex");
    const w = await hooksChannel.watch(t, signal(), { afterRuns: 3 });
    fake.emit("prompt_submitted");
    fake.emit("interrupted");
    const pending = await Promise.race([
      w?.settled,
      new Promise<string>((r) => setTimeout(() => r("pending"), 30)),
    ]);
    expect(pending).toBe("pending");
    fake.emit("prompt_submitted");
    fake.emit("turn_stopped", { text: "run 4" });
    expect(await w?.settled).toMatchObject({ settled: true, runs: 4, lastText: "run 4" });
  });

  it("a text equal to the previous turn's is the turn's own: the recorder names the turn that wrote it", async () => {
    const t = live("codex");
    const w = await hooksChannel.watch(t, signal(), { afterRuns: 3 });
    fake.emit("prompt_submitted");
    fake.emit("turn_stopped", { text: "run 3" });
    expect(await w?.settled).toMatchObject({ settled: true, runs: 4, lastText: "run 3" });
  });

  it("cursor-agent's text that lands after its stop is waited for", async () => {
    const t = live("cursor-agent");
    const w = await hooksChannel.watch(t, signal(), { afterRuns: 3 });
    fake.emit("prompt_submitted", { generation_id: "g4" });
    fake.emit("turn_stopped", { generation_id: "g4" });
    let reads = 0;
    // afterAgentResponse, a few reads after the stop.
    fake.onRead = () => {
      if (++reads === 3) fake.emit("turn_stopped", { generation_id: "g4", text: "late" });
      return undefined;
    };
    expect(await w?.settled).toMatchObject({ settled: true, runs: 4, lastText: "late" });
  });

  it("a failed turn carries its error and not the previous text", async () => {
    const t = live("codex");
    const w = await hooksChannel.watch(t, signal(), { afterRuns: 3 });
    fake.emit("prompt_submitted");
    fake.emit("turn_failed", { message: "overloaded" });
    const r = await w?.settled;
    expect(r).toMatchObject({ settled: true, lastError: "overloaded" });
    expect(r?.lastText).toBeUndefined();
  });

  it("a dialog ends the watch unsettled, needs_permission", async () => {
    const t = live("codex");
    const w = await hooksChannel.watch(t, signal(), { afterRuns: 3 });
    fake.emit("prompt_submitted");
    fake.emit("permission_requested", { message: "Bash" });
    expect(await w?.settled).toMatchObject({
      settled: false,
      status: "needs_permission",
      reason: "permission dialog: Bash",
      blocked: { kind: "permission", title: "Bash" },
    });
  });

  it("a new session counts its own turns; pinned to the old one, it rejects as a restart", async () => {
    const t = live("codex");
    const free = await hooksChannel.watch(t, signal(), { afterRuns: 3 });
    const pinned = await hooksChannel.watch(t, signal(), { afterRuns: 3, inc: SESSION });
    const caught = pinned?.settled.catch((e: unknown) => e);
    fake.emit("session_start", { source: "startup", session_id: "s2" });
    fake.emit("prompt_submitted", { session_id: "s2" });
    fake.emit("turn_stopped", { session_id: "s2", text: "new session" });
    expect(await free?.settled).toMatchObject({
      settled: true,
      runs: 1,
      incarnation: "s2",
      lastText: "new session",
    });
    expect(await caught).toBeInstanceOf(AgentRestartedError);
  });

  it("a text at the 64 KB cap lost its tail: marked truncated", async () => {
    const t = live("codex");
    const w = await hooksChannel.watch(t, signal(), { afterRuns: 3 });
    fake.emit("prompt_submitted");
    fake.emit("turn_stopped", { text: "x".repeat(64 * 1024) });
    expect(await w?.settled).toMatchObject({ settled: true, lastTextTruncated: true });
  });

  it("an aborted watch ends unknown; a record that vanishes hands the agent back to polling", async () => {
    const t = live("codex");
    const stop = new AbortController();
    const w = await hooksChannel.watch(t, stop.signal, { afterRuns: 3 });
    stop.abort();
    expect(await w?.settled).toMatchObject({ settled: false, status: "unknown" });
    const w2 = await hooksChannel.watch(t, signal(), { afterRuns: 3 });
    fake.onRead = () => true;
    expect(await w2?.settled).toMatchObject({
      settled: false,
      status: "unknown",
      reason: "no OSC 7501 record for the pane",
    });
  });

  it("a pane that dies under a held watch reads dead, though its record still says working", async () => {
    const t = live("codex");
    fake.emit("prompt_submitted");
    const w = await hooksChannel.watch(t, signal(), {});
    // A few seconds on, tmux no longer has the pane.
    paneLive = false;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 6000);
    try {
      expect(await w?.settled).toMatchObject({
        settled: false,
        status: null,
        reason: "the pane is gone",
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("lastRun with nothing past the baseline in time: unsettled, never a guess", async () => {
    const t = live("codex");
    const r = await hooksChannel.lastRun(t, { afterRuns: 3, ms: 50 });
    expect(r).toMatchObject({ settled: false });
  });

  it("the wait seam watches a hooks agent from a send's fence and reads the run's text", async () => {
    const t = live("codex");
    const hooks = ctlAgentHooks(db);
    const ref = { kind: "agent" as const, workstream: WS, id: "codex", afterRuns: 3 };
    const handle = await hooks.watchAgent(ref, signal(), { owed: false });
    expect(handle?.afterRuns).toBe(3);
    await deliver(t, "work", {});
    fake.emit("turn_stopped", { text: "worked" });
    expect(await handle?.settled).toMatchObject({ settled: true, runs: 4, lastText: "worked" });
  });
});

describe("last text of a turn that ended before the read", () => {
  const signal = () => new AbortController().signal;

  it("a turn over before the wait first read it still gives its text", async () => {
    const t = live("codex");
    fake.emit("prompt_submitted");
    fake.emit("turn_stopped", { text: "run 4\nCLOSE: T1" });
    expect(await hooksChannel.lastRun(t, { afterRuns: 3, ms: 100 })).toMatchObject({
      settled: true,
      runs: 4,
      lastText: "run 4\nCLOSE: T1",
    });
    // So does a watch from an earlier baseline that first reads it over.
    const w = await hooksChannel.watch(t, signal(), { afterRuns: 3 });
    expect(await w?.settled).toMatchObject({
      settled: true,
      runs: 4,
      lastText: "run 4\nCLOSE: T1",
    });
  });

  it("a turn that failed before the watch's first read settles with its error when the send's time is known", async () => {
    const t = live("codex");
    // The send's own time (taken before its paste), then the turn fails before any read.
    const sentAt = Date.now() - 5_000;
    const sent = { ...t, sent: { at: sentAt, runs: 3, ack: "confirmed" } };
    fake.emit("prompt_submitted", { now: sentAt + 1_000 });
    fake.emit("turn_failed", { message: "overloaded", now: sentAt + 2_000 });
    const failed = await hooksChannel.lastRun(sent, { afterRuns: 3, ms: 50 });
    // A failed turn settles no run: the error is the answer, never an earlier turn's text.
    expect(failed).toMatchObject({ settled: true, lastError: "overloaded", runs: 3 });
    expect(failed?.lastText).toBeUndefined();
    const w = await hooksChannel.watch(sent, signal(), { afterRuns: 3 });
    expect(w?.initial.status).not.toBe("busy");
    expect(await w?.settled).toMatchObject({ settled: true, lastError: "overloaded" });
  });

  it("an error from before the send is an earlier turn's: the watch keeps waiting, never settles on it", async () => {
    const t = live("codex");
    const sentAt = Date.now();
    fake.emit("prompt_submitted", { now: sentAt - 20_000 });
    fake.emit("turn_failed", { message: "old", now: sentAt - 10_000 });
    const old = await hooksChannel.lastRun(
      { ...t, sent: { at: sentAt, runs: 3, ack: "confirmed" } },
      { afterRuns: 3, ms: 50 },
    );
    expect(old).toMatchObject({ settled: false });
    expect(old?.lastError).toBeUndefined();
  });

  it("an error in the send's own second, from before it: the confirmed send overwrote it, so the wait never settles on it", async () => {
    const t = live("codex");
    // The record is `error` at the top of a second; mu's gate reads it and pastes in that
    // same second. A confirmed send needs the record to flip busy (or a turn to settle), and
    // either replaces the `error` record: it cannot be read again as this turn's failure.
    const failedAt = Math.floor(Date.now() / 1000) * 1000 - 10_000;
    fake.emit("prompt_submitted", { now: failedAt - 1_000 });
    fake.emit("turn_failed", { message: "old", now: failedAt });
    const sent = await deliver(t, "again", {});
    expect(sent.ack).toBe("confirmed");
    expect(fake.errorAt()).toBeUndefined();
    const same = {
      ...t,
      sent: { at: failedAt + 500, runs: sent.runsBefore ?? 3, ack: "confirmed" },
    };
    const w = await hooksChannel.watch(same, signal(), { afterRuns: sent.runsBefore ?? 3 });
    expect(w?.initial.status).toBe("busy");
    fake.emit("turn_stopped", { text: "the answer" });
    expect(await w?.settled).toMatchObject({ settled: true, lastText: "the answer" });
  });

  describe("an error record in the send's own second (follow's floor)", () => {
    const second = () => Math.floor(Date.now() / 1000) * 1000 - 10_000;

    it("a turn settled past the baseline while the old error record stays: it settles on the turn's text, not as a failure", async () => {
      const t = live("codex");
      const s = second();
      // The Stop recorder and the OSC record are independent writes: the turn's Stop is in
      // hook_turns, and the pane still shows the older error from the send's second.
      fake.emit("prompt_submitted", { now: s - 1_000 });
      fake.emit("turn_stopped", { text: "the answer" });
      fake.emit("turn_failed", { message: "old", now: s + 100 });
      const sent = { ...t, sent: { at: s + 500, runs: 3, ack: "confirmed" } };
      const w = await hooksChannel.watch(sent, signal(), { afterRuns: 3 });
      const r = await w?.settled;
      expect(r).toMatchObject({ settled: true, runs: 4, lastText: "the answer" });
      expect(r?.lastError).toBeUndefined();
    });

    it("a confirmed send whose turn failed in that second, before the first read, settles with its error", async () => {
      const t = live("codex");
      const s = second();
      fake.emit("prompt_submitted", { now: s + 200 });
      fake.emit("turn_failed", { message: "overloaded", now: s + 800 });
      const sent = { ...t, sent: { at: s + 500, runs: 3, ack: "confirmed" } };
      const w = await hooksChannel.watch(sent, signal(), { afterRuns: 3 });
      expect(await w?.settled).toMatchObject({ settled: true, lastError: "overloaded" });
    });

    it("an unconfirmed send, or a baseline that is not the send's own, never seeds an error as this turn's", async () => {
      const t = live("codex");
      const s = second();
      fake.emit("prompt_submitted", { now: s - 1_000 });
      fake.emit("turn_failed", { message: "old", now: s + 100 });
      for (const sent of [
        { at: s + 500, runs: 3, ack: "unknown" },
        { at: s + 500, runs: 3 },
        { at: s + 500, runs: 1, ack: "confirmed" },
      ]) {
        const r = await hooksChannel.lastRun({ ...t, sent }, { afterRuns: 3, ms: 50 });
        expect(r).toMatchObject({ settled: false });
        expect(r?.lastError).toBeUndefined();
      }
    });
  });

  it("a failed turn over before the read, with no send time to tell it by, is the recovery's: unsettled", async () => {
    const t = live("codex");
    fake.emit("prompt_submitted");
    fake.emit("turn_failed", { message: "overloaded" });
    const failed = await hooksChannel.lastRun(t, { afterRuns: 3, ms: 50 });
    expect(failed).toMatchObject({ settled: false });
    expect(failed?.lastText).toBeUndefined();
  });

  it("cursor-agent: its late text is waited for even when the stop was read first", async () => {
    const t = live("cursor-agent");
    fake.emit("prompt_submitted", { generation_id: "g4" });
    fake.emit("turn_stopped", { generation_id: "g4" });
    let reads = 0;
    fake.onRead = () => {
      if (++reads === 3) fake.emit("turn_stopped", { generation_id: "g4", text: "late" });
      return undefined;
    };
    expect(await hooksChannel.lastRun(t, { afterRuns: 3, ms: 100 })).toMatchObject({
      settled: true,
      runs: 4,
      lastText: "late",
    });
  });
});
