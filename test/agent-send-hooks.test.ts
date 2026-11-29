// `mu agent send` and `mu agent answer` on the `hooks` channel (spec D4, U8),
// and its `--interrupt`, `--fresh`, `--wait` (settle and last text) and `mu
// agent abort` (U9), through the CLI: a fake hook harness
// (test/_fake-harness.ts) writes murmur inbox events for pane %3 and answers
// the keys mu types into it.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { runStopHook, type StopDecision, type StopHookDeps } from "../src/hook-stop.js";
import { claimTask } from "../src/tasks/claim.js";
import { addTask } from "../src/tasks/edit.js";
import { getTask, listNotes } from "../src/tasks.js";
import { resetSleep, setSleepForTests } from "../src/tmux.js";
import { ensureWorkstream } from "../src/workstream.js";
import { insertTestAgent as insertAgent } from "./_agent-pane.js";
import { withEnv } from "./_env.js";
import { type FakeHarness, fakeHarness } from "./_fake-harness.js";
import { rmFixtureDir } from "./_fs.js";
import { installMux, type MuxHarness } from "./_mux.js";
import { runCli, runCliJson } from "./_runCli.js";

let dir: string;
let dbPath: string;
let db: Db;
let mux: MuxHarness;
let fake: FakeHarness;
/** What `paneResult` reads of the agent's pane: running, exited (a retained pane), or gone. */
let paneState: "live" | "dead" | "gone";
/** An async action a test runs when mu next reads the pane (a hook that runs as a turn ends). */
let atRead: (() => Promise<void>) | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mash-"));
  dbPath = join(dir, "mu.db");
  db = openDb({ path: dbPath });
  ensureWorkstream(db, "auth");
  insertAgent(db, {
    name: "cdx",
    workstream: "auth",
    paneId: "%3",
    cli: "codex",
    channel: "hooks",
  });
  insertAgent(db, { name: "pia", workstream: "auth", paneId: "%1", cli: "pi", channel: "ctl" });
  fake = fakeHarness(dir, "%3", "sess-1", db);
  paneState = "live";
  // A codex that has taken a prompt and settled it: an idle record and one settled turn.
  fake.emit("session_start", { source: "startup" });
  fake.emit("prompt_submitted");
  fake.emit("turn_stopped", { text: "earlier" });
  setSleepForTests(async () => {});
  atRead = undefined;
  mux = installMux("tmux", async (args) => {
    await atRead?.();
    return (
      fake.tmux(args) ??
      (args[0] === "display-message" && paneState === "gone"
        ? { stdout: "", stderr: `can't find pane: ${args[args.indexOf("-t") + 1]}`, exitCode: 1 }
        : undefined) ?? {
        stdout:
          args[0] === "display-message"
            ? // A live pane, for a held watch's liveness check.
              `${(args.at(-1) ?? "")
                .replace("#{pane_id}", args[args.indexOf("-t") + 1] ?? "")
                .replace("#{pane_dead}", paneState === "dead" ? "1" : "0")
                .replace(/#\{[^}]+\}/g, "")}\n`
            : args[0] !== "list-panes"
              ? ""
              : args.includes("-s")
                ? // The session's panes, as the reconcile before a wait lists them.
                  "@1|%1|pi\n@1|%3|codex\n"
                : `%1||\n%3|${fake.option()}|1\n`,
        stderr: "",
        exitCode: 0,
      }
    );
  });
});

afterEach(() => {
  mux.restore();
  resetSleep();
  db.close();
  rmFixtureDir(dir);
});

const sendOps = () =>
  (
    db.prepare("SELECT payload FROM ops WHERE intent = 'agent.send' ORDER BY rowid").all() as {
      payload: string;
    }[]
  ).map((r) => r.payload);

describe("mu agent send to a hooks agent", () => {
  it("pastes once and reports the confirming run count", async () => {
    const { data, exitCode } = await runCliJson(
      ["agent", "send", "cdx", "hello there", "-w", "auth", "--json"],
      dbPath,
    );
    expect(exitCode).toBeNull();
    expect(data).toMatchObject({
      agentName: "cdx",
      transport: "hooks",
      ack: "confirmed",
      runCount: 1,
      delivered: true,
    });
    expect(fake.submitted).toEqual(["hello there"]);
    expect(sendOps()).toEqual([
      expect.stringMatching(/^agent send cdx \(mode=plain transport=hooks.*, 11 bytes\)$/),
    ]);
  });

  it("no ack: delivered false with the unconfirmed reason, exit 0, never resent", async () => {
    fake.acks = false;
    let r: Awaited<ReturnType<typeof runCliJson>> | undefined;
    await withEnv("MU_SEND_ACK_MS", "500", async () => {
      r = await runCliJson(["agent", "send", "cdx", "hi", "-w", "auth", "--json"], dbPath);
    });
    expect(r?.exitCode).toBeNull();
    expect(r?.data).toMatchObject({
      transport: "hooks",
      ack: "unknown",
      delivered: false,
      undelivered: { reason: "unconfirmed" },
    });
    expect(fake.calls.filter((c) => c[0] === "paste-buffer")).toHaveLength(1);
  });

  it("codex lost the Enter: the text sat in its input line, the submit key pressed once more (spec D4)", async () => {
    fake.screen = (input) => `  >_ OpenAI Codex (v0.164.0)\n› ${input}\n  ? for shortcuts\n`;
    fake.swallowEnters = 1;
    const { data } = await runCliJson(
      ["agent", "send", "cdx", "hello there", "-w", "auth", "--json"],
      dbPath,
    );
    expect(data).toMatchObject({ ack: "confirmed", submitRetry: true, delivered: true });
    expect(fake.submitted).toEqual(["hello there"]);
    expect(fake.calls.filter((c) => c[0] === "paste-buffer")).toHaveLength(1);
    // Not the first prompt (the session started): no ready wait.
    expect(data).not.toHaveProperty("readyScreen");
  });

  it("a pi on the hooks fallback is unchanged: no screen read, no submit retry", async () => {
    db.prepare("DELETE FROM agents WHERE name = 'cdx'").run();
    insertAgent(db, { name: "pih", workstream: "auth", paneId: "%3", cli: "pi", channel: "hooks" });
    fake.screen = (input) => `  >_ OpenAI Codex\n› ${input}\n`;
    fake.swallowEnters = 1;
    let r: Awaited<ReturnType<typeof runCliJson>> | undefined;
    await withEnv("MU_SEND_ACK_MS", "500", async () => {
      r = await runCliJson(["agent", "send", "pih", "hi there", "-w", "auth", "--json"], dbPath);
    });
    expect(r?.data).toMatchObject({ transport: "hooks", ack: "unknown", delivered: false });
    expect(r?.data).not.toHaveProperty("submitRetry");
    expect(fake.calls.filter((c) => c[0] === "capture-pane")).toHaveLength(0);
    expect(fake.calls.filter((c) => c[0] === "send-keys" && c.includes("Enter"))).toHaveLength(1);
  });

  it("a blocked agent is refused with exit 4 and the answer hint; nothing is typed", async () => {
    fake.emit("prompt_submitted");
    fake.emit("permission_requested", { message: "Bash" });
    const { doc, exitCode } = await runCliJson(
      ["agent", "send", "cdx", "hi", "-w", "auth", "--force", "--json"],
      dbPath,
    );
    expect(exitCode).toBe(4);
    expect(doc).toMatchObject({ error: "AgentSendGateError" });
    expect(JSON.stringify(doc)).toContain("mu agent answer cdx");
    expect(fake.calls).toEqual([]);
  });

  it("--force is the gate's override on hooks, and still a usage error on a pi plain send", async () => {
    fake.emit("prompt_submitted");
    const refused = await runCliJson(
      ["agent", "send", "cdx", "hi", "-w", "auth", "--json"],
      dbPath,
    );
    expect(refused.exitCode).toBe(4);
    // A pane already working shows no busy flip, and no turn settled: the paste is unconfirmed.
    let forced: Awaited<ReturnType<typeof runCliJson>> | undefined;
    await withEnv("MU_SEND_ACK_MS", "100", async () => {
      forced = await runCliJson(
        ["agent", "send", "cdx", "hi", "-w", "auth", "--force", "--json"],
        dbPath,
      );
    });
    expect(forced?.exitCode).toBeNull();
    expect(forced?.data).toMatchObject({ transport: "hooks", ack: "unknown", runCount: 1 });
    const pi = await runCliJson(
      ["agent", "send", "pia", "hi", "-w", "auth", "--force", "--json"],
      dbPath,
    );
    expect(pi.exitCode).toBe(2);
    expect(pi.doc).toMatchObject({ error: "UsageError" });
  });

  it("--steer is refused with exit 2, naming the channel; nothing is typed", async () => {
    const { doc, exitCode } = await runCliJson(
      ["agent", "send", "cdx", "hi", "-w", "auth", "--steer", "--json"],
      dbPath,
    );
    expect(exitCode).toBe(2);
    expect(doc).toMatchObject({ error: "AgentSteerUnsupportedError" });
    expect(JSON.stringify(doc)).toContain("hooks channel");
    expect(fake.calls).toEqual([]);
  });

  it("human output names the channel and the run", async () => {
    const r = await runCli(["agent", "send", "cdx", "hello", "-w", "auth"], dbPath);
    expect(r.exitCode).toBeNull();
    expect(r.stdout).toContain("via hooks, confirmed: run 1");
  });
});

describe("a check sent to a just-spawned codex pane (tasks-or-calls: another family)", () => {
  /** A codex pane before its first prompt: an idle record and no turn row, as codex's session starts with that prompt. */
  const beforeFirstPrompt = (): void => {
    fake.beforeFirstPrompt();
    fake.onSubmit = () => {
      fake.emit("session_start", { source: "startup" });
      fake.emit("prompt_submitted");
    };
  };
  it("--fresh --wait is refused (its state reads unknown) and types nothing", async () => {
    beforeFirstPrompt();
    const { doc, exitCode } = await runCliJson(
      ["agent", "send", "cdx", "refute F1", "-w", "auth", "--fresh", "--wait", "--json"],
      dbPath,
    );
    expect(exitCode).toBe(4);
    expect(doc).toMatchObject({ error: "AgentSendGateError" });
    expect(JSON.stringify(doc)).toContain("no turn record for the pane yet");
    expect(fake.calls).toEqual([]);
  });

  it("a plain send passes the gate (a record, no turn row, live pane): pasted once, confirmed by the busy flip", async () => {
    beforeFirstPrompt();
    const { data, exitCode } = await runCliJson(
      ["agent", "send", "cdx", "refute F1", "-w", "auth", "--json"],
      dbPath,
    );
    expect(exitCode).toBeNull();
    expect(data).toMatchObject({ transport: "hooks", ack: "confirmed" });
    // No turn has settled, so there is no count to report.
    expect(data).not.toHaveProperty("runCount");
    expect(fake.submitted).toEqual(["refute F1"]);
  });

  it("no ack: unknown, delivered false, never resent", async () => {
    beforeFirstPrompt();
    fake.onSubmit = null;
    fake.acks = false;
    let r: Awaited<ReturnType<typeof runCliJson>> | undefined;
    await withEnv("MU_SEND_ACK_MS", "500", async () => {
      r = await runCliJson(["agent", "send", "cdx", "hi", "-w", "auth", "--json"], dbPath);
    });
    expect(r?.data).toMatchObject({ ack: "unknown", delivered: false });
    expect(fake.calls.filter((c) => c[0] === "paste-buffer")).toHaveLength(1);
    // mu has sent to it since its spawn: no row no longer means no turn (it may be running).
    const again = await runCliJson(["agent", "send", "cdx", "hi", "-w", "auth", "--json"], dbPath);
    expect(again.exitCode).toBe(4);
    expect(JSON.stringify(again.doc)).toContain("no turn record for the pane yet");
    expect(fake.calls.filter((c) => c[0] === "paste-buffer")).toHaveLength(1);
  });

  it("an unconfirmed first send to a pane a dialog holds: the timed-out wait says so with the pane tail, never ends as input", async () => {
    beforeFirstPrompt();
    fake.onSubmit = null;
    fake.acks = false;
    await withEnv("MU_SEND_ACK_MS", "50", async () => {
      await runCliJson(["agent", "send", "cdx", "hi", "-w", "auth", "--json"], dbPath);
    });
    expect(sendOps().at(-1)).toMatch(/ ack=unknown runs=0 at=\d{4}-\d\d-\d\dT[^ ,]+Z/);
    fake.screen = () =>
      "  Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, quit\n";
    await withEnv("MU_HOOK_SILENCE_MS", "1", async () => {
      const { data, exitCode } = await runCliJson(
        ["wait", "agent:auth/cdx", "--timeout", "0.3", "--json"],
        dbPath,
      );
      expect(exitCode).toBeNull();
      expect(data).toMatchObject({ firing: { kind: "heartbeat" } });
      const notices = (data as { notices?: string[] }).notices ?? [];
      expect(notices.join("\n")).toContain("agent cdx has sent no hook event");
      expect(notices.join("\n")).toContain("1. Yes, continue");
    });
  });

  it("a codex pane with NO record at all (stuck at its trust dialog): the timed-out wait still gives the advisory with the pane tail", async () => {
    beforeFirstPrompt();
    // The harness reports nothing: no OSC record is readable, and the paste is never acked.
    fake.onRead = () => true;
    fake.onSubmit = null;
    fake.acks = false;
    await withEnv("MU_SEND_ACK_MS", "50", async () => {
      await runCliJson(["agent", "send", "cdx", "hi", "-w", "auth", "--json"], dbPath);
    });
    fake.screen = () =>
      "  Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, quit\n";
    await withEnv("MU_HOOK_SILENCE_MS", "1", async () => {
      const { data } = await runCliJson(
        ["wait", "agent:auth/cdx", "--timeout", "0.3", "--json"],
        dbPath,
      );
      const notices = (data as { notices?: string[] }).notices ?? [];
      expect(notices.join("\n")).toContain("agent cdx has sent no hook event");
      expect(notices.join("\n")).toContain("1. Yes, continue");
    });
  });

  it("a confirmed turn that started and stopped before the send's op was written is no silence (review repro)", async () => {
    beforeFirstPrompt();
    // The whole turn runs inside the send's ack wait: prompt and stop both precede recordSend.
    fake.onSubmit = () => {
      fake.emit("session_start", { source: "startup" });
      fake.emit("prompt_submitted");
      fake.emit("turn_stopped", { text: "All done" });
    };
    const sent = await runCliJson(["agent", "send", "cdx", "go", "-w", "auth", "--json"], dbPath);
    expect(sent.data).toMatchObject({ ack: "confirmed" });
    await withEnv("MU_HOOK_SILENCE_MS", "1", async () => {
      const { data, exitCode } = await runCliJson(
        ["wait", "agent:auth/cdx", "--timeout", "0.3", "--json"],
        dbPath,
      );
      expect(exitCode).not.toBe(7);
      expect(JSON.stringify(data)).not.toContain("no hook event");
    });
  });

  it("a launcher slow to start codex: the first send waits MU_FIRST_SEND_ACK_MS, later ones MU_SEND_ACK_MS", async () => {
    beforeFirstPrompt();
    // The harness reads the paste only after 10 more pane reads (a launcher installing plugins).
    let pending: (() => void) | null = null;
    let reads = 0;
    const late = (fire: () => void): void => {
      reads = 0;
      pending = fire;
    };
    fake.onSubmit = () =>
      late(() => {
        fake.emit("session_start", { source: "startup" });
        fake.emit("prompt_submitted");
      });
    fake.onRead = () => {
      if (pending !== null && ++reads >= 10) {
        const fire = pending;
        pending = null;
        fire();
      }
      return undefined;
    };
    let first: Awaited<ReturnType<typeof runCliJson>> | undefined;
    let later: Awaited<ReturnType<typeof runCliJson>> | undefined;
    await withEnv("MU_SEND_ACK_MS", "500", async () => {
      await withEnv("MU_FIRST_SEND_ACK_MS", "5000", async () => {
        first = await runCliJson(
          ["agent", "send", "cdx", "refute F1", "-w", "auth", "--json"],
          dbPath,
        );
        fake.emit("turn_stopped", { text: "done" });
        // codex now has a row: the same slow ack is past MU_SEND_ACK_MS.
        fake.onSubmit = () => late(() => fake.emit("prompt_submitted"));
        later = await runCliJson(["agent", "send", "cdx", "again", "-w", "auth", "--json"], dbPath);
      });
    });
    expect(first?.data).toMatchObject({ transport: "hooks", ack: "confirmed" });
    expect(later?.data).toMatchObject({ ack: "unknown", delivered: false });
    expect(JSON.stringify(later?.data)).toContain("within 500ms");
    expect(fake.submitted).toEqual(["refute F1", "again"]);
  });

  it("an agent mu has sent to since its spawn (a rebuilt murmur store lost its row) is refused unless --force", async () => {
    beforeFirstPrompt();
    const op = db.prepare(
      `INSERT INTO ops (hlc, machine_id, group_id, intent, entity, key, op, payload, created_at)
       VALUES (?, 'm', ?, 'agent.send', 'agent', 'auth', 'put', 'agent send cdx (mode=plain, 2 bytes)', ?)`,
    );
    db.prepare(
      "UPDATE agents SET created_at = '2026-01-02T00:00:00.000Z' WHERE name = 'cdx'",
    ).run();
    op.run("1", "g1", "2026-01-03T00:00:00.000Z");
    const refused = await runCliJson(["agent", "send", "cdx", "x", "-w", "auth", "--json"], dbPath);
    expect(refused.exitCode).toBe(4);
    expect(JSON.stringify(refused.doc)).toContain("no turn record for the pane yet");
    expect(fake.calls).toEqual([]);
    // A send to an earlier incarnation of the name does not count.
    db.prepare("DELETE FROM ops WHERE group_id = 'g1'").run();
    op.run("0", "g0", "2026-01-01T00:00:00.000Z");
    const first = await runCliJson(["agent", "send", "cdx", "hi", "-w", "auth", "--json"], dbPath);
    expect(first.exitCode).toBeNull();
    expect(first.data).toMatchObject({ ack: "confirmed" });
  });

  it("a dead or gone pane is still refused unless --force; an immediate-start harness (claude) with a record needs no session id", async () => {
    beforeFirstPrompt();
    for (const state of ["dead", "gone"] as const) {
      paneState = state;
      const r = await runCliJson(["agent", "send", "cdx", "hi", "-w", "auth", "--json"], dbPath);
      expect(r.exitCode, state).toBe(4);
      expect(JSON.stringify(r.doc), state).toContain("no turn record for the pane yet");
    }
    paneState = "live";
    db.prepare("UPDATE agents SET cli = 'claude' WHERE name = 'cdx'").run();
    // Its record is the readiness (D6): no turn row, no session id yet, and the send goes through.
    const claude = await runCliJson(["agent", "send", "cdx", "hi", "-w", "auth", "--json"], dbPath);
    expect(claude.exitCode).toBeNull();
    expect(claude.data).toMatchObject({ transport: "hooks", ack: "confirmed" });
    expect(fake.submitted).toEqual(["hi"]);
  });

  it("--wait, as the recipe says: pasted, confirmed by the first run, and its last text answers", async () => {
    beforeFirstPrompt();
    const text = "VERDICT: F1 REFUTED the guard runs first\nEVIDENCE: src/x.ts:12";
    let reads = 0;
    fake.onRead = () => {
      if (fake.submitted.length > 0 && ++reads === 3) fake.emit("turn_stopped", { text });
      return undefined;
    };
    const { data, exitCode } = await runCliJson(
      ["agent", "send", "cdx", "refute F1", "-w", "auth", "--wait", "--json"],
      dbPath,
    );
    expect(exitCode).toBeNull();
    expect(fake.submitted).toEqual(["refute F1"]);
    expect(data).toMatchObject({
      firing: { kind: "settled", ref: "agent:auth/cdx", incarnation: "sess-1", runs: 1 },
      sent: { transport: "hooks", ack: "confirmed", delivered: true },
      snapshots: [{ settled: true, lastText: text }],
    });
  });
});

describe("mu agent answer", () => {
  it("types the choice into a blocked agent's dialog, confirmed by the next event, and records it", async () => {
    fake.emit("prompt_submitted");
    fake.emit("permission_requested", { message: "Bash" });
    const { data, exitCode } = await runCliJson(
      ["agent", "answer", "cdx", "1", "-w", "auth", "--json"],
      dbPath,
    );
    expect(exitCode).toBeNull();
    expect(data).toEqual({ agentName: "cdx", transport: "hooks", keys: ["1"], ack: "confirmed" });
    expect(fake.calls).toEqual([["send-keys", "-t", "%3", "-l", "--", "1"]]);
    expect(sendOps()).toEqual([
      expect.stringContaining("mode=answer transport=hooks ack=confirmed"),
    ]);
  });

  it("refuses an agent with no pending dialog (exit 4), unless --force", async () => {
    const refused = await runCliJson(
      ["agent", "answer", "cdx", "y", "-w", "auth", "--json"],
      dbPath,
    );
    expect(refused.exitCode).toBe(4);
    expect(refused.doc).toMatchObject({ error: "AgentNotBlockedError" });
    expect(fake.calls).toEqual([]);
    let forced: Awaited<ReturnType<typeof runCliJson>> | undefined;
    await withEnv("MU_SEND_ACK_MS", "500", async () => {
      forced = await runCliJson(
        ["agent", "answer", "cdx", "y", "-w", "auth", "--force", "--json"],
        dbPath,
      );
    });
    expect(forced?.data).toMatchObject({ keys: ["y"], ack: "unknown" });
  });

  it("a pi agent's dialog is answered in its pane (exit 2); a multi-line choice is a usage error", async () => {
    const pi = await runCliJson(["agent", "answer", "pia", "1", "-w", "auth", "--json"], dbPath);
    expect(pi.exitCode).toBe(2);
    expect(pi.doc).toMatchObject({ error: "AgentAnswerUnsupportedError" });
    const bad = await runCliJson(
      ["agent", "answer", "cdx", "1\nrm -rf x", "-w", "auth", "--json"],
      dbPath,
    );
    expect(bad.exitCode).toBe(2);
    expect(bad.doc).toMatchObject({ error: "UsageError" });
    expect(fake.calls).toEqual([]);
  });
});

describe("mu agent send --interrupt, --fresh, --wait and mu agent abort on hooks (U9)", () => {
  const asClaude = (): void => {
    db.prepare("UPDATE agents SET cli = 'claude' WHERE name = 'cdx'").run();
    fake.onEscape = "silent";
    fake.freshCommand = "/clear";
  };

  it("--interrupt a running codex: Escape, its Interrupt, the paste; the run is fenced for the next wait", async () => {
    fake.emit("prompt_submitted");
    const { data, doc, exitCode } = await runCliJson(
      ["agent", "send", "cdx", "stop that", "-w", "auth", "--interrupt", "--json"],
      dbPath,
    );
    expect(exitCode).toBeNull();
    expect(data).toMatchObject({
      transport: "hooks",
      interrupt: true,
      wasBusy: true,
      stopped: "confirmed",
      ack: "confirmed",
      runCount: 1,
      runs: 1,
      incarnation: "sess-1",
      delivered: true,
    });
    expect(fake.calls[0]).toEqual(["send-keys", "-t", "%3", "--", "Escape"]);
    expect(fake.submitted).toEqual(["stop that"]);
    expect(JSON.stringify(doc)).toContain("agent:auth/cdx@1#sess-1");
    expect(sendOps()).toEqual([
      expect.stringContaining("mode=interrupt transport=hooks wasBusy=true stopped=confirmed"),
    ]);
  });

  it("--interrupt a running claude: its record leaves working, the send lands, and mu writes nothing", async () => {
    asClaude();
    fake.onEscape = "event";
    fake.emit("prompt_submitted");
    const r = await runCli(
      ["agent", "send", "cdx", "stop that", "-w", "auth", "--interrupt"],
      dbPath,
    );
    expect(r.exitCode).toBeNull();
    expect(r.stdout).toContain("via hooks, interrupted a busy run, confirmed: run 1");
    expect(r.stderr).toBe("");
    expect(fake.submitted).toEqual(["stop that"]);
  });

  it("--interrupt whose Escape did not stop the turn: exit 5, the text not sent", async () => {
    asClaude();
    fake.emit("prompt_submitted");
    const r = await runCliJson(
      [
        "agent",
        "send",
        "cdx",
        "stop that",
        "-w",
        "auth",
        "--interrupt",
        "--timeout",
        "0.2",
        "--json",
      ],
      dbPath,
    );
    expect(r.exitCode).toBe(5);
    expect(r.doc).toMatchObject({ error: "AgentAbortTimeoutError" });
    expect(fake.calls.filter((c) => c.includes("Escape"))).toHaveLength(1);
    expect(fake.submitted).toEqual([]);
  });

  it("--interrupt whose paste is not acknowledged: delivered false, unconfirmed, nothing armed", async () => {
    fake.emit("prompt_submitted");
    fake.acks = false;
    let r: Awaited<ReturnType<typeof runCliJson>> | undefined;
    await withEnv("MU_SEND_ACK_MS", "500", async () => {
      r = await runCliJson(
        ["agent", "send", "cdx", "stop that", "-w", "auth", "--interrupt", "--json"],
        dbPath,
      );
    });
    expect(r?.exitCode).toBeNull();
    expect(r?.data).toMatchObject({
      stopped: "confirmed",
      ack: "unknown",
      delivered: false,
      undelivered: { reason: "unconfirmed" },
    });
    expect(r?.data).not.toHaveProperty("runs");
    expect(fake.calls.filter((c) => c[0] === "paste-buffer")).toHaveLength(1);
  });

  it("mu agent abort: confirmed and settled by the record leaving working; an Escape that does nothing is exit 5", async () => {
    fake.emit("prompt_submitted");
    const codex = await runCliJson(["agent", "abort", "cdx", "-w", "auth", "--json"], dbPath);
    expect(codex.exitCode).toBeNull();
    expect(codex.data).toMatchObject({
      before: "busy",
      after: "idle",
      aborted: true,
      settled: true,
      stopped: "confirmed",
    });
    expect(fake.submitted).toEqual([]);
    const idle = await runCli(["agent", "abort", "cdx", "-w", "auth"], dbPath);
    expect(idle.stdout).toContain("nothing to abort");
    asClaude();
    fake.emit("prompt_submitted");
    const silent = await runCliJson(
      ["agent", "abort", "cdx", "-w", "auth", "--timeout", "0.2", "--json"],
      dbPath,
    );
    expect(silent.exitCode).toBe(5);
    expect(silent.doc).toMatchObject({ error: "AgentAbortTimeoutError" });
  });

  it("--fresh: the harness's fresh command, then the text, confirmed by a settled run in the new session", async () => {
    fake.freshMode = "first-prompt";
    // The new session's first turn settles after mu's paste: its Stop names the new session.
    fake.onRead = () => {
      if (fake.submitted.length === 2 && fake.record()?.state === "working") {
        fake.emit("turn_stopped", { text: "fresh" });
      }
      return undefined;
    };
    const { data, exitCode } = await runCliJson(
      ["agent", "send", "cdx", "start over", "-w", "auth", "--fresh", "--json"],
      dbPath,
    );
    expect(exitCode).toBeNull();
    expect(data).toMatchObject({
      transport: "hooks",
      fresh: true,
      ack: "confirmed",
      runCount: 1,
      delivered: true,
    });
    expect(fake.submitted).toEqual(["/new", "start over"]);
  });

  it("--fresh to claude when /clear started no new session: the text still follows, unconfirmed and never resent", async () => {
    asClaude();
    fake.freshMode = "ignored";
    let r: Awaited<ReturnType<typeof runCliJson>> | undefined;
    await withEnv("MU_SEND_ACK_MS", "200", async () => {
      r = await runCliJson(
        ["agent", "send", "cdx", "start over", "-w", "auth", "--fresh", "--json"],
        dbPath,
      );
    });
    expect(r?.exitCode).toBeNull();
    expect(r?.data).toMatchObject({ fresh: true, ack: "unknown", delivered: false });
    expect(fake.submitted).toEqual(["/clear", "start over"]);
  });

  it("send --wait: settle returns the turn's last text, and its CLOSE block closes the task", async () => {
    addTask(db, { workstream: "auth", localId: "t1", title: "t1" });
    await claimTask(db, "t1", { workstream: "auth", agentName: "cdx" });
    const text = 'Done.\n\nCLOSE: task=t1 evidence="npm test: 3 passed"\nREPORT:\nall done';
    let reads = 0;
    fake.onRead = () => {
      // The harness ends the turn after the paste's ack and the wait's first read saw it running:
      // a text read only once the turn is over cannot be told from an earlier turn's.
      if (fake.submitted.length > 0 && ++reads === 3) fake.emit("turn_stopped", { text });
      return undefined;
    };
    const { data, exitCode } = await runCliJson(
      ["agent", "send", "cdx", "do t1", "-w", "auth", "--wait", "--json"],
      dbPath,
    );
    expect(exitCode).toBeNull();
    expect(data).toMatchObject({
      firing: { kind: "settled", ref: "agent:auth/cdx", incarnation: "sess-1", runs: 2 },
      sent: { transport: "hooks", ack: "confirmed", delivered: true },
      snapshots: [{ settled: true, lastText: text, close: { applied: true, task: "t1" } }],
    });
    expect(getTask(db, "t1", "auth")?.status).toBe("CLOSED");
  });

  it("send --wait: the worker's Stop hook applied its CLOSE block first; the wait reads it already applied", async () => {
    addTask(db, { workstream: "auth", localId: "t1", title: "t1" });
    await claimTask(db, "t1", { workstream: "auth", agentName: "cdx" });
    const text = 'Done.\n\nCLOSE: task=t1 evidence="npm test: 3 passed"\nREPORT:\nall done';
    // tmux 100 > zsh 200 > codex launcher 300 (anchored as cdx) > codex.real 301 > sh 400 > hook 500
    const rows: [number, number, string][] = [
      [100, 1, "tmux new-session -d -s mu-auth"],
      [200, 100, "-zsh"],
      [300, 200, "/usr/local/bin/codex --dangerously-bypass-approvals-and-sandbox"],
      [301, 300, "/opt/codex/bin/codex.real --dangerously-bypass-approvals-and-sandbox"],
      [400, 301, "/bin/sh -c mu hook stop codex"],
      [500, 400, "node /usr/local/lib/mu/dist/cli.js hook stop codex"],
    ];
    const deps: StopHookDeps = {
      table: () => new Map(rows.map(([pid, ppid, args]) => [pid, { pid, ppid, started: 1, args }])),
      self: 500,
      anchor: (row) =>
        row.pid === 300
          ? {
              agent_name: "cdx",
              workstream: "auth",
              cli: "codex",
              orchestrator: false,
              remote_key: null,
            }
          : null,
      env: {},
    };
    let decision: StopDecision | undefined;
    let reads = 0;
    // codex runs mu's Stop hook as the turn ends: it records the turn and applies the block.
    atRead = async () => {
      if (fake.submitted.length > 0 && ++reads === 3) {
        decision = await runStopHook(
          db,
          "codex",
          {
            hook_event_name: "Stop",
            session_id: "sess-1",
            transcript_path: "/tmp/rollout.jsonl",
            stop_hook_active: false,
            last_assistant_message: text,
          },
          {},
          deps,
        );
        fake.go("idle");
      }
    };
    const { data, exitCode } = await runCliJson(
      ["agent", "send", "cdx", "do t1", "-w", "auth", "--wait", "--json"],
      dbPath,
    );
    expect(exitCode).toBeNull();
    expect(decision).toMatchObject({ decision: "allow" });
    expect(decision?.decision === "allow" && decision.why).toContain("applied (t1 closed)");
    expect(data).toMatchObject({
      firing: { kind: "settled", ref: "agent:auth/cdx", incarnation: "sess-1", runs: 2 },
      snapshots: [
        {
          settled: true,
          lastText: text,
          close: { applied: false, task: "t1", reason: "already applied", replayedClose: true },
        },
      ],
    });
    expect(getTask(db, "t1", "auth")?.status).toBe("CLOSED");
    const closes = db
      .prepare("SELECT COUNT(*) AS n FROM ops WHERE entity = 'task' AND intent = 'close.apply'")
      .get() as { n: number };
    expect(closes.n).toBe(1);
    expect(listNotes(db, "t1", "auth").map((n) => n.kind)).toEqual(["report", "close"]);
  });

  it("send --wait: a dialog the turn opens ends the wait as input, never as a finished run", async () => {
    let reads = 0;
    fake.onRead = () => {
      if (fake.submitted.length > 0 && ++reads === 2) {
        fake.emit("permission_requested", { message: "Bash" });
      }
      return undefined;
    };
    const { data, exitCode } = await runCliJson(
      ["agent", "send", "cdx", "do t1", "-w", "auth", "--wait", "--json"],
      dbPath,
    );
    expect(exitCode).toBe(7);
    expect(data).toMatchObject({
      firing: { kind: "input", ref: "agent:auth/cdx" },
      snapshots: [{ blocked: { kind: "permission", title: "Bash" } }],
    });
  });
});
