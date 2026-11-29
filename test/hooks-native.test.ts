// The hooks channel's native path, end to end through its real call sites: `deliver` (the
// send, its gate and ack) and `hooksChannel.watch` read an OSC 7501 record from a fake
// multiplexer joined with `hook_turns` rows the Stop recorder wrote, over a real temp DB.
// The fake harness in test/_fake-harness.ts drives the same reader for the other hooks tests.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentSendGateError } from "../src/agents/errors.js";
import { insertAgent } from "../src/agents.js";
import { resetHooksPaneForTests } from "../src/channels/hooks-pane.js";
import { channelTarget, deliver, hooksChannel, hooksRunBaseline } from "../src/channels/index.js";
import { type Db, openDb } from "../src/db.js";
import { type ProcessRow, setProcessTableReaderForTests } from "../src/hook-chain.js";
import { recordStop } from "../src/hook-record.js";
import type { PaneProgram } from "../src/mux/types.js";
import { type MuxBackend, setMuxForTests, tmuxBackend } from "../src/mux.js";
import { setSleepForTests } from "../src/tmux.js";
import { withEnv } from "./_env.js";

let dir: string;
let db: Db;
let record: PaneProgram | undefined;
let onPaste: () => void;
let pastes: string[];
let screen: string;

const idle = (): PaneProgram => ({ state: "idle", kind: null, msg: null, sinceMs: Date.now() });
const working = (): PaneProgram => ({
  state: "working",
  kind: null,
  msg: null,
  sinceMs: Date.now(),
});
const stop = (text: string) =>
  recordStop(
    db,
    { paneId: "%3", identity: null },
    { session_id: "s1", last_assistant_message: text },
  );

const codexReady = [
  "│ >_ OpenAI Codex (v0.164.0)          │",
  "",
  "› Ask Codex to do anything",
  "",
  "  ? for shortcuts                                  100% context left",
].join("\n");

function harnessUp(args: string): void {
  const row: ProcessRow = { pid: 100, ppid: 1, started: 1, args };
  setProcessTableReaderForTests(() => new Map([[100, row]]));
}

function target(cli: "claude" | "codex") {
  harnessUp(cli === "claude" ? "/usr/local/bin/claude" : "/opt/codex/bin/codex.real --yolo");
  const agent = insertAgent(db, {
    name: "w1",
    workstream: "ws",
    paneId: "%3",
    cli,
    command: cli,
    channel: "hooks",
  });
  return channelTarget(db, agent);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-hooks-native-"));
  db = openDb({ path: join(dir, "mu.db") });
  record = undefined;
  pastes = [];
  onPaste = () => {};
  screen = codexReady;
  const mux: MuxBackend = {
    ...tmuxBackend,
    name: "tmux",
    paneProgram: async () => record,
    panePid: async () => 100,
    paneResult: async () => ({ state: "running" }),
    capture: async () => screen,
    pasteToPane: async (_ref, text) => {
      pastes.push(text);
      onPaste();
    },
  };
  setMuxForTests(mux);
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

const signal = () => new AbortController().signal;
const ACK = (fn: () => Promise<void>) => withEnv("MU_SEND_ACK_MS", "30", fn);

describe("deliver on the native hooks path", () => {
  it("a busy flip confirms the send", async () => {
    const t = target("claude");
    stop("one");
    record = idle();
    onPaste = () => {
      record = working();
    };
    await ACK(async () => {
      const r = await deliver(t, "next", {});
      expect(r).toMatchObject({
        transport: "hooks",
        ack: "confirmed",
        runCount: 1,
        sessionId: "s1",
      });
      expect(pastes).toEqual(["next"]);
    });
  });

  it("a fast turn between polls (flip missed, turns rose) confirms it", async () => {
    const t = target("claude");
    stop("one");
    record = idle();
    onPaste = () => stop("two"); // the whole turn ran before mu looked: idle -> idle, count up
    await ACK(async () => {
      const r = await deliver(t, "next", {});
      expect(r).toMatchObject({ ack: "confirmed", runCount: 2 });
    });
  });

  it("a wait after a confirmed fast turn starts from the count read before the paste, unchanged", async () => {
    const t = target("claude");
    stop("one");
    record = idle();
    // Two turns settle before mu looks again: the count read afterwards is 3, the baseline is 1.
    onPaste = () => {
      stop("two");
      stop("three");
    };
    await ACK(async () => {
      const r = await deliver(t, "next", {});
      expect(r).toMatchObject({ ack: "confirmed", runCount: 3, runsBefore: 1 });
      expect(hooksRunBaseline(r)).toEqual({ runs: 1, incarnation: "s1" });
    });
  });

  it("neither a flip nor a turn: unknown, pasted once, never resent", async () => {
    const t = target("claude");
    stop("one");
    record = idle();
    let warned: string | undefined;
    await ACK(async () => {
      const r = await deliver(t, "next", { onUndelivered: (w) => (warned = w.reason) });
      expect(r).toMatchObject({ ack: "unknown", runCount: 1 });
      expect(pastes).toEqual(["next"]);
      expect(warned).toBe("unconfirmed");
    });
  });

  it("the gate refuses a working or permission-blocked pane, and a crashed one", async () => {
    const t = target("claude");
    stop("one");
    record = working();
    await expect(deliver(t, "x", {})).rejects.toMatchObject({ state: "running" });
    record = { state: "blocked", kind: "permission", msg: "Bash", sinceMs: Date.now() };
    await expect(deliver(t, "x", { force: true })).rejects.toMatchObject({ state: "blocked" });
    record = working();
    harnessUp("-zsh"); // the harness died; vtmux's record outlived it
    await expect(deliver(t, "x", {})).rejects.toBeInstanceOf(AgentSendGateError);
    expect(pastes).toEqual([]);
  });

  it("no OSC record: the send is refused as unknown", async () => {
    const t = target("claude");
    stop("one");
    record = undefined;
    await expect(deliver(t, "x", {})).rejects.toMatchObject({ state: "unknown" });
    expect(pastes).toEqual([]);
  });

  it("a codex pane with a record but no turn row yet takes mu's first prompt, and the flip confirms it", async () => {
    const t = target("codex");
    record = idle();
    // Without the caller's first-prompt evidence the pane is still unknown.
    await expect(deliver(t, "go", {})).rejects.toMatchObject({ state: "unknown" });
    onPaste = () => {
      record = working();
    };
    await withEnv("MU_FIRST_SEND_ACK_MS", "30", async () => {
      const r = await deliver(t, "go", { firstPrompt: true });
      expect(r).toMatchObject({ ack: "confirmed", readyScreen: "ready" });
      expect(pastes).toEqual(["go"]);
    });
  });
});

describe("watch on the native hooks path", () => {
  const settledOrNot = async (p: Promise<unknown>): Promise<boolean> =>
    await Promise.race([
      p.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 20)),
    ]);

  it("a turn that runs and stops settles on the turns rise, with the Stop's text", async () => {
    const t = target("claude");
    stop("one");
    record = idle();
    const w = await hooksChannel.watch(t, signal(), {});
    expect(w?.afterRuns).toBe(1);
    record = working();
    stop("two");
    record = idle();
    expect(await w?.settled).toMatchObject({
      settled: true,
      runs: 2,
      incarnation: "s1",
      lastText: "two",
    });
  });

  it("a fast turn the watch never saw working (idle -> idle, turns up) settles too", async () => {
    const t = target("claude");
    stop("one");
    record = idle();
    const w = await hooksChannel.watch(t, signal(), { afterRuns: 1 });
    stop("two");
    expect(await w?.settled).toMatchObject({ settled: true, runs: 2, lastText: "two" });
  });

  it("with no turn row yet (0 settled turns) it is watched, and never settles on 0 > 0", async () => {
    const t = target("claude");
    record = idle(); // a record, no Stop recorded
    const w = await hooksChannel.watch(t, signal(), {});
    expect(w).toBeDefined();
    expect(w?.afterRuns).toBe(0);
    expect(await settledOrNot((w as { settled: Promise<unknown> }).settled)).toBe(false);
    record = working();
    stop("first");
    record = idle();
    expect(await w?.settled).toMatchObject({ settled: true, runs: 1, lastText: "first" });
  });

  it("a baseline the turn has not passed keeps the agent busy until it ends", async () => {
    const t = target("claude");
    stop("one");
    record = working();
    const w = await hooksChannel.watch(t, signal(), { afterRuns: 1 });
    expect(w?.initial.status).toBe("busy");
    expect(await settledOrNot((w as { settled: Promise<unknown> }).settled)).toBe(false);
    stop("two");
    record = idle();
    expect(await w?.settled).toMatchObject({ settled: true, runs: 2 });
  });

  it("no OSC record: nothing to watch", async () => {
    const t = target("claude");
    stop("one");
    record = undefined;
    expect(await hooksChannel.watch(t, signal(), {})).toBeUndefined();
  });
});
