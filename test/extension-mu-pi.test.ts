import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MuRunner } from "../extension/delegate.js";
import {
  delegatesOsc,
  emitDelegatesStatus,
  resetDelegatesStatusForTests,
  resetPaneRoleForTests,
  roleOsc,
  setTtyWriterForTests,
} from "../extension/delegate-osc.js";
import {
  clearPendingPaneOption,
  reportPendingPaneOption,
  setPaneOptionRunnerForTests,
} from "../extension/delegate-pane-option.js";
import muPi, {
  commandName,
  FRESH_COMMAND,
  FRESH_TIMEOUT_MS,
  isUiBlocked,
  LAST_TEXT_MAX_BYTES,
  LAST_TEXT_TRUNCATED,
  type MuPiCommandContext,
  type MuPiContext,
} from "../extension/mu-pi.js";
import { CtlUnknownOpError, ctlProbe, ctlRequest } from "../src/ctl/client.js";
import {
  CTL_FEATURES,
  CTL_MSGID_MEMORY,
  CTL_OPS,
  INCARNATION_MISMATCH,
} from "../src/ctl/protocol.js";

type Handler = (event: unknown, ctx: MuPiContext) => unknown;

type Command = {
  description: string;
  handler: (a: string, c: MuPiCommandContext) => Promise<void>;
};

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Command>();
  const sendUserMessage = vi.fn(async (_t: string, _o?: unknown) => {});
  const ctx = {
    idle: true,
    isIdle: () => ctx.idle,
    hasPendingMessages: () => false,
    abort: vi.fn(),
  };
  const pi = {
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    sendUserMessage,
    registerCommand(name: string, c: Command) {
      commands.set(name, c);
    },
    registerTool: vi.fn(),
    sendMessage: vi.fn(),
    events: { emit: vi.fn() },
  };
  const emit = async (event: string, extra: Record<string, unknown> = {}) => {
    for (const h of handlers.get(event) ?? []) await h({ type: event, ...extra }, ctx);
  };
  return { pi, ctx, emit, sendUserMessage, handlers, commands };
}

let dir: string;
let sock: string;
let fake: ReturnType<typeof fakePi>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mupi-"));
  sock = join(dir, "sub", "a.sock");
  process.env.MU_CTL_SOCK = sock;
  process.env.MU_MANAGED_AGENT = "1"; // spawn sets both; keeps mu_delegate out of these tests
  process.env.MU_AGENT_NAME = "worker-9";
  process.env.MU_WORKSTREAM = "ws";
  fake = fakePi();
  muPi(fake.pi);
});

afterEach(async () => {
  await fake.emit("session_shutdown");
  for (const k of ["MU_CTL_SOCK", "MU_MANAGED_AGENT", "MU_AGENT_NAME", "MU_WORKSTREAM"])
    delete process.env[k];
  rmSync(dir, { recursive: true, force: true });
});

describe("mu pi extension", () => {
  it("serves no socket when MU_CTL_SOCK is unset (only the nudge)", async () => {
    const key = "MU_CTL_SOCK";
    delete process.env[key];
    const other = fakePi();
    muPi(other.pi);
    expect([...other.handlers.keys()].sort()).toEqual(
      [
        "agent_before_settle",
        "input",
        "session_shutdown",
        "session_start",
        "ui_prompt_end",
        "ui_prompt_start",
      ].sort(),
    );
  });

  it("every mu it runs carries the session as MU_ACTOR_*, once a session started", async () => {
    const key = "MU_CTL_SOCK";
    delete process.env[key];
    const other = fakePi();
    const calls: { args: readonly string[]; env?: Record<string, string | undefined> }[] = [];
    const run: MuRunner = async (args, _s, _i, opts) => {
      calls.push({ args, ...(opts?.env ? { env: opts.env } : {}) });
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: "" };
    };
    muPi(other.pi, run);
    const sm = { getSessionId: () => "s-7", getSessionFile: () => undefined };
    Object.assign(other.ctx, { sessionManager: sm });
    await other.emit("session_start");
    await other.emit("agent_before_settle", { outcome: "completed" });
    const owned = calls.find((c) => c.args[0] === "task" && c.args[1] === "owned-by");
    expect(owned?.env).toMatchObject({ MU_ACTOR_SESSION: "pi:s-7", MU_ACTOR_ANCHOR: "" });
    // An inherited (parent pi's) PI_SESSION_* is unset, so the empty anchor
    // cannot fall back to the parent's session file.
    expect(owned?.env && "PI_SESSION_ID" in owned.env).toBe(true);
    expect(owned?.env?.PI_SESSION_ID).toBeUndefined();
    expect(owned?.env && "PI_SESSION_FILE" in owned.env).toBe(true);
    expect(owned?.env?.PI_SESSION_FILE).toBeUndefined();
  });

  it("serves hello and status after session_start, socket mode 0600", async () => {
    await fake.emit("session_start");
    const hello = await ctlRequest(sock, { op: "hello" });
    expect(hello).toMatchObject({ v: 1, ok: true, agent: "worker-9", workstream: "ws" });
    // Run from source: ops reported, no build-time extVersion.
    expect(hello).toMatchObject({ ops: [...CTL_OPS] });
    expect(hello.ok && hello.extVersion).toBeUndefined();
    const probe = await ctlProbe(sock);
    expect(probe).toMatchObject({ kind: "ok", status: { state: "idle", runs: 0, pending: false } });
    expect(statSync(sock).mode & 0o777).toBe(0o600);
  });

  it("tracks busy / idle / runs from agent events", async () => {
    await fake.emit("session_start");
    await fake.emit("agent_start");
    expect(await ctlRequest(sock, { op: "status" })).toMatchObject({ state: "busy", runs: 0 });
    await fake.emit("agent_settled");
    expect(await ctlRequest(sock, { op: "status" })).toMatchObject({ state: "idle", runs: 1 });
  });

  it("status carries the running tool (innermost, latest started); a settle clears it", async () => {
    await fake.emit("session_start");
    const tool = async () =>
      (await ctlRequest(sock, { op: "status" })).ok && (await ctlProbe(sock));
    expect(await tool()).toMatchObject({ kind: "ok", status: { tool: null } });
    await fake.emit("agent_start");
    await fake.emit("tool_execution_start", { toolCallId: "c1", toolName: "bash" });
    await fake.emit("tool_execution_start", { toolCallId: "c1/1", toolName: "read" });
    expect(await tool()).toMatchObject({ status: { tool: { name: "read" } } });
    await fake.emit("tool_execution_end", { toolCallId: "c1/1" });
    expect(await tool()).toMatchObject({ status: { tool: { name: "bash" } } });
    await fake.emit("agent_settled"); // an aborted run never emits tool_execution_end
    expect(await tool()).toMatchObject({ status: { tool: null } });
  });

  it("status reports a tool's quiet_ms: output from it or a tool it called resets it", async () => {
    await fake.emit("session_start");
    await fake.emit("agent_start");
    const quiet = async () => {
      const p = await ctlProbe(sock);
      return p.kind === "ok" ? p.status.tool?.quiet_ms : undefined;
    };
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
    try {
      await fake.emit("tool_execution_start", { toolCallId: "c1", toolName: "codemode" });
      vi.setSystemTime(1_060_000);
      expect(await quiet()).toBe(60_000);
      await fake.emit("tool_execution_update", { toolCallId: "c1/1", parentToolCallId: "c1" });
      vi.setSystemTime(1_065_000);
      expect(await quiet()).toBe(5_000);
      await fake.emit("tool_execution_update", { toolCallId: "c1" });
      expect(await quiet()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("send: plain when idle, followUp when busy, steer when asked", async () => {
    await fake.emit("session_start");
    expect(await ctlRequest(sock, { op: "send", text: "a" })).toMatchObject({ v: 1, ok: true });
    expect(fake.sendUserMessage).toHaveBeenLastCalledWith("a");
    fake.ctx.idle = false;
    await ctlRequest(sock, { op: "send", text: "b" });
    expect(fake.sendUserMessage).toHaveBeenLastCalledWith("b", { deliverAs: "followUp" });
    await ctlRequest(sock, { op: "send", text: "c", mode: "steer" });
    expect(fake.sendUserMessage).toHaveBeenLastCalledWith("c", { deliverAs: "steer" });
  });

  it("send replies with the status measured before dispatch (the wait baseline)", async () => {
    await fake.emit("session_start");
    // A run that starts and settles inside the dispatch must not move the baseline.
    fake.sendUserMessage.mockImplementationOnce(async () => {
      await fake.emit("agent_start");
      await fake.emit("agent_settled");
    });
    const r = await ctlRequest(sock, { op: "send", text: "a" });
    expect(r).toMatchObject({ v: 1, ok: true, state: "idle", runs: 0, pending: false });
    expect(r.ok && typeof r.since).toBe("number");
    expect(await ctlRequest(sock, { op: "wait", afterRuns: 0 })).toMatchObject({ runs: 1 });
  });

  it("wait {afterRuns:0} stays pending until agent_settled", async () => {
    await fake.emit("session_start");
    await fake.emit("agent_start");
    let settled = false;
    const p = ctlRequest(sock, { op: "wait", afterRuns: 0 }).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    await fake.emit("agent_settled");
    expect(await p).toMatchObject({ v: 1, ok: true, state: "idle", runs: 1 });
  });

  it("wait {afterRuns:N} for a future N skips settles at or below N", async () => {
    await fake.emit("session_start");
    let settled = false;
    const p = ctlRequest(sock, { op: "wait", afterRuns: 1 }).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 30));
    await fake.emit("agent_start");
    await fake.emit("agent_settled"); // runs 1: not past N
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    await fake.emit("agent_start");
    await fake.emit("agent_settled"); // runs 2
    expect(await p).toMatchObject({ v: 1, ok: true, state: "idle", runs: 2 });
  });

  it("wait resolves immediately when a run already settled past afterRuns", async () => {
    await fake.emit("session_start");
    await fake.emit("agent_start");
    await fake.emit("agent_settled");
    expect(await ctlRequest(sock, { op: "wait", afterRuns: 0 })).toMatchObject({ runs: 1 });
  });

  describe("extension dialogs (ui_prompt_start / ui_prompt_end)", () => {
    afterEach(async () => {
      // The open-dialog stack is process-global: drain it between tests.
      while (isUiBlocked()) await fake.emit("ui_prompt_end", { kind: "confirm" });
    });

    it("status carries blocked while a dialog is open, nested prompts included", async () => {
      await fake.emit("session_start");
      await fake.emit("agent_start");
      expect(await ctlRequest(sock, { op: "status" })).not.toHaveProperty("blocked");
      await fake.emit("ui_prompt_start", { kind: "confirm", title: "Run rm -rf?" });
      await fake.emit("ui_prompt_start", { kind: "input" });
      expect(isUiBlocked()).toBe(true);
      const st = await ctlRequest(sock, { op: "status" });
      expect(st).toMatchObject({ state: "busy", blocked: { kind: "input" } });
      expect(st.ok && st.blocked?.title).toBeUndefined();
      await fake.emit("ui_prompt_end", { kind: "input" });
      expect(await ctlProbe(sock)).toMatchObject({
        kind: "ok",
        status: { state: "busy", blocked: { kind: "confirm", title: "Run rm -rf?" } },
      });
      await fake.emit("ui_prompt_end", { kind: "confirm" });
      expect(isUiBlocked()).toBe(false);
      expect(await ctlRequest(sock, { op: "status" })).not.toHaveProperty("blocked");
    });

    it("wait with returnOnBlocked ends on a dialog, runs unchanged", async () => {
      await fake.emit("session_start");
      await fake.emit("agent_start");
      const p = ctlRequest(sock, { op: "wait", afterRuns: 0, returnOnBlocked: true });
      await new Promise((r) => setTimeout(r, 20));
      await fake.emit("ui_prompt_start", { kind: "select", title: "Pick one" });
      const r = await p;
      expect(r).toMatchObject({
        ok: true,
        ended: "blocked",
        runs: 0,
        blocked: { kind: "select", title: "Pick one" },
      });
      expect(r).not.toHaveProperty("lastText");
      // Already open: a new wait returns at once.
      expect(
        await ctlRequest(sock, { op: "wait", afterRuns: 0, returnOnBlocked: true }),
      ).toMatchObject({ ended: "blocked" });
    });

    it("wait without returnOnBlocked holds through a dialog until the settle", async () => {
      await fake.emit("session_start");
      await fake.emit("agent_start");
      let done = false;
      const p = ctlRequest(sock, { op: "wait", afterRuns: 0 }).then((r) => {
        done = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 20));
      await fake.emit("ui_prompt_start", { kind: "confirm" });
      await new Promise((r) => setTimeout(r, 20));
      expect(done).toBe(false);
      await fake.emit("ui_prompt_end", { kind: "confirm" });
      await fake.emit("agent_settled");
      expect(await p).toMatchObject({ ended: "settled", runs: 1 });
    });
  });

  describe("lastText", () => {
    const assistant = (...content: unknown[]) => ({ role: "assistant", content });
    const run = async (messages: unknown[]) => {
      await fake.emit("agent_start");
      const p = ctlRequest(sock, { op: "wait", afterRuns: 0 });
      await new Promise((r) => setTimeout(r, 20));
      await fake.emit("agent_end", { messages });
      await fake.emit("agent_settled");
      return p;
    };

    it("wait carries the final assistant message's text parts only", async () => {
      await fake.emit("session_start");
      const r = await run([
        { role: "user", content: [{ type: "text", text: "q" }] },
        assistant({ type: "text", text: "early" }),
        assistant(
          { type: "thinking", thinking: "hmm" },
          { type: "text", text: "ans" },
          { type: "toolCall", id: "1", name: "bash", arguments: {} },
          { type: "text", text: "wer" },
        ),
      ]);
      expect(r).toMatchObject({ ok: true, runs: 1, lastText: "answer" });
      // An already-settled wait returns the same text.
      expect(await ctlRequest(sock, { op: "wait", afterRuns: 0 })).toMatchObject({
        lastText: "answer",
      });
    });

    it("status reports the session file from the start, before any run settles", async () => {
      await fake.emit("session_start");
      Object.assign(fake.ctx, { sessionManager: { getSessionFile: () => "/s/early.jsonl" } });
      expect(await ctlRequest(sock, { op: "status" })).toMatchObject({
        ok: true,
        runs: 0,
        sessionFile: "/s/early.jsonl",
      });
    });

    it("wait carries the settled run's session file", async () => {
      await fake.emit("session_start");
      Object.assign(fake.ctx, { sessionManager: { getSessionFile: () => "/s/delegate.jsonl" } });
      const r = await run([assistant({ type: "text", text: "a" })]);
      expect(r).toMatchObject({ ok: true, lastText: "a", sessionFile: "/s/delegate.jsonl" });
    });

    it("is empty when the run ended with only tool calls or no agent_end", async () => {
      await fake.emit("session_start");
      const r = await run([assistant({ type: "toolCall", id: "1", name: "bash", arguments: {} })]);
      expect(r).toMatchObject({ ok: true, lastText: "" });
      expect(r).not.toHaveProperty("sessionFile"); // no session manager in this ctx
      await fake.emit("agent_start");
      const p = ctlRequest(sock, { op: "wait", afterRuns: 1 });
      await new Promise((r) => setTimeout(r, 20));
      await fake.emit("agent_settled");
      expect(await p).toMatchObject({ runs: 2, lastText: "" });
    });

    it("wait carries lastError when the run stopped on an API error, and drops it on the next clean run", async () => {
      await fake.emit("session_start");
      const r = await run([
        { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded" },
      ]);
      expect(r).toMatchObject({ ok: true, lastText: "", lastError: "529 overloaded" });
      // A retry that recovered: the last agent_end is clean.
      await fake.emit("agent_start");
      const p = ctlRequest(sock, { op: "wait", afterRuns: 1 });
      await new Promise((r2) => setTimeout(r2, 20));
      await fake.emit("agent_end", { messages: [assistant({ type: "text", text: "ok" })] });
      await fake.emit("agent_settled");
      const clean = await p;
      expect(clean).toMatchObject({ lastText: "ok" });
      expect((clean as { lastError?: string }).lastError).toBeUndefined();
    });

    it("the last agent_end before the settle wins", async () => {
      await fake.emit("session_start");
      await fake.emit("agent_start");
      await fake.emit("agent_end", { messages: [assistant({ type: "text", text: "first" })] });
      await fake.emit("agent_end", { messages: [assistant({ type: "text", text: "second" })] });
      await fake.emit("agent_settled");
      expect(await ctlRequest(sock, { op: "wait", afterRuns: 0 })).toMatchObject({
        lastText: "second",
      });
    });

    it("a runaway answer keeps its TAIL under the 64 KiB cap, marker first, and says so", async () => {
      await fake.emit("session_start");
      const r = await run([assistant({ type: "text", text: `${"x".repeat(70 * 1024)}END` })]);
      const text = (r as { lastText?: string }).lastText ?? "";
      expect(text.startsWith(`${LAST_TEXT_TRUNCATED}\n`)).toBe(true);
      expect(text.endsWith("xxEND")).toBe(true);
      expect(Buffer.byteLength(text)).toBe(
        LAST_TEXT_MAX_BYTES + 1 + Buffer.byteLength(LAST_TEXT_TRUNCATED),
      );
      expect(r).toMatchObject({ lastTextTruncated: true });
    });

    it("a 70 KiB preamble keeps the final CLOSE block whole", async () => {
      await fake.emit("session_start");
      const block = 'CLOSE: task=t evidence="ok"\nREPORT:\ndone';
      const r = await run([
        assistant({ type: "text", text: `${"p".repeat(70 * 1024)}\n${block}` }),
      ]);
      const text = (r as { lastText?: string }).lastText ?? "";
      expect(text.endsWith(`\n${block}`)).toBe(true);
      expect(r).toMatchObject({ lastTextTruncated: true });
    });

    it("a 70 KiB report is flagged truncated and keeps the end of the message", async () => {
      await fake.emit("session_start");
      const r = await run([
        assistant({
          type: "text",
          text: `CLOSE: task=t evidence="ok"\nREPORT:\n${"r".repeat(70 * 1024)}`,
        }),
      ]);
      const text = (r as { lastText?: string }).lastText ?? "";
      expect(text).not.toContain("CLOSE:");
      expect(r).toMatchObject({ lastTextTruncated: true });
    });

    it("an answer under the cap carries no lastTextTruncated, and the flag clears on the next run", async () => {
      await fake.emit("session_start");
      const big = await run([assistant({ type: "text", text: "y".repeat(70 * 1024) })]);
      expect(big).toMatchObject({ lastTextTruncated: true });
      await fake.emit("agent_start");
      const p = ctlRequest(sock, { op: "wait", afterRuns: 1 });
      await new Promise((r) => setTimeout(r, 20));
      await fake.emit("agent_end", { messages: [assistant({ type: "text", text: "small" })] });
      await fake.emit("agent_settled");
      const small = await p;
      expect(small).toMatchObject({ lastText: "small" });
      expect(small).not.toHaveProperty("lastTextTruncated");
    });
  });

  it("wait with timeoutMs replies timeout", async () => {
    await fake.emit("session_start");
    const r = await ctlRequest(sock, { op: "wait", afterRuns: 5, timeoutMs: 50 });
    expect(r).toEqual({ v: 1, ok: false, error: "timeout" });
  });

  it("abort calls ctx.abort when busy and reports wasBusy", async () => {
    await fake.emit("session_start");
    fake.ctx.idle = false;
    expect(await ctlRequest(sock, { op: "abort" })).toMatchObject({ ok: true, wasBusy: true });
    expect(fake.ctx.abort).toHaveBeenCalledOnce();
  });

  it("abort on a settled (idle) pi is a no-op reporting wasBusy=false", async () => {
    await fake.emit("session_start");
    expect(await ctlRequest(sock, { op: "abort" })).toMatchObject({ ok: true, wasBusy: false });
    expect(fake.ctx.abort).not.toHaveBeenCalled();
  });

  describe("interrupt", () => {
    const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
    const order: string[] = [];
    /** A busy pi whose abort settles the running turn ("old") on the next tick. */
    async function busyPi(settles = true): Promise<void> {
      order.length = 0;
      await fake.emit("session_start");
      await fake.emit("agent_start");
      fake.ctx.idle = false;
      fake.ctx.hasPendingMessages = () => true;
      fake.ctx.abort.mockImplementation(() => {
        order.push("abort");
        if (!settles) return;
        setTimeout(async () => {
          fake.ctx.idle = true;
          fake.ctx.hasPendingMessages = () => false;
          await fake.emit("agent_end", { messages: [assistant("old")] });
          order.push("settled");
          await fake.emit("agent_settled");
        }, 10);
      });
      fake.sendUserMessage.mockImplementation(async (t: string) => {
        order.push(`send:${t}`);
        fake.ctx.idle = false;
        await fake.emit("agent_start");
      });
    }

    it("busy: aborts, waits for settle, then sends the text as a new run", async () => {
      await busyPi();
      const r = await ctlRequest(sock, { op: "interrupt", text: "stop, do X" });
      expect(order).toEqual(["abort", "settled", "send:stop, do X"]);
      // A new run, not a queued follow-up or steer.
      expect(fake.sendUserMessage).toHaveBeenLastCalledWith("stop, do X");
      // runs: after the aborted run settled, before the send; pending: before the abort.
      expect(r).toMatchObject({ ok: true, wasBusy: true, pending: true, runs: 1 });
    });

    it("the returned runs is the wait baseline for the new run, not the aborted one", async () => {
      await busyPi();
      const r = await ctlRequest(sock, { op: "interrupt", text: "go" });
      const runs = (r as { runs?: number }).runs ?? -1;
      const p = ctlRequest(sock, { op: "wait", afterRuns: runs });
      await new Promise((res) => setTimeout(res, 20));
      await fake.emit("agent_end", { messages: [assistant("new")] });
      await fake.emit("agent_settled");
      expect(await p).toMatchObject({ ok: true, lastText: "new" });
    });

    it("idle: just sends", async () => {
      await fake.emit("session_start");
      const r = await ctlRequest(sock, { op: "interrupt", text: "hi" });
      expect(fake.ctx.abort).not.toHaveBeenCalled();
      expect(fake.sendUserMessage).toHaveBeenLastCalledWith("hi");
      expect(r).toMatchObject({ ok: true, wasBusy: false, pending: false, runs: 0 });
    });

    it("no settle within timeoutMs: replies timeout and sends nothing", async () => {
      await busyPi(false);
      const r = await ctlRequest(sock, { op: "interrupt", text: "x", timeoutMs: 50 });
      expect(r).toEqual({ v: 1, ok: false, error: "timeout" });
      expect(fake.sendUserMessage).not.toHaveBeenCalled();
    });
  });

  const incarnationOf = (r: unknown): string => {
    const i = (r as { incarnation?: unknown }).incarnation;
    if (typeof i !== "string") throw new Error("reply carries no incarnation");
    return i;
  };

  describe("incarnation and msgId receipts", () => {
    it("every ok reply carries one stable incarnation; hello lists features, ops unchanged", async () => {
      await fake.emit("session_start");
      const hello = await ctlRequest(sock, { op: "hello" });
      expect(hello).toMatchObject({ ops: [...CTL_OPS], features: [...CTL_FEATURES] });
      expect(CTL_FEATURES).toEqual(["incarnation", "msgId", "fence"]);
      const inc = incarnationOf(hello);
      expect(incarnationOf(await ctlRequest(sock, { op: "status" }))).toBe(inc);
      expect(incarnationOf(await ctlRequest(sock, { op: "send", text: "a" }))).toBe(inc);
      expect(incarnationOf(await ctlRequest(sock, { op: "wait", afterRuns: -1 }))).toBe(inc);
      expect(incarnationOf(await ctlRequest(sock, { op: "interrupt", text: "b" }))).toBe(inc);
    });

    it("survives a simulated /new (factory re-run) and is new after a pi restart", async () => {
      await fake.emit("session_start");
      const inc = incarnationOf(await ctlRequest(sock, { op: "status" }));
      await fake.emit("session_shutdown", { reason: "new" });
      const next = fakePi();
      muPi(next.pi);
      await next.emit("session_start", { reason: "new" });
      expect(incarnationOf(await ctlRequest(sock, { op: "status" }))).toBe(inc);
      // Quit drops the process-global entry; the next process starts a new one.
      await next.emit("session_shutdown", { reason: "quit" });
      const again = fakePi();
      muPi(again.pi);
      await again.emit("session_start");
      expect(incarnationOf(await ctlRequest(sock, { op: "status" }))).not.toBe(inc);
      await again.emit("session_shutdown", { reason: "quit" });
    });

    it("a /reload onto a pre-incarnation Shared back-fills the fields (hello, send, status work)", async () => {
      await fake.emit("session_start");
      await fake.emit("session_shutdown", { reason: "reload" });
      // Shape the surviving entry like the one older code left behind.
      const entry = (globalThis as Record<symbol, Map<string, Record<string, unknown>>>)[
        Symbol.for("mu.pi.ctl")
      ]?.get(sock);
      if (!entry) throw new Error("no shared entry");
      delete entry.incarnation;
      delete entry.accepted;
      const next = fakePi();
      muPi(next.pi);
      await next.emit("session_start", { reason: "reload" });
      const hello = await ctlRequest(sock, { op: "hello" });
      const inc = incarnationOf(hello);
      const sent = await ctlRequest(sock, { op: "send", text: "x", msgId: "up1" });
      expect(sent).toMatchObject({ ok: true, incarnation: inc });
      expect(await ctlRequest(sock, { op: "status", msgId: "up1" })).toMatchObject({
        ok: true,
        msg: { accepted: true },
      });
      fake = next; // afterEach shuts this one down
    });

    it("send with msgId: status{msgId} confirms it with the send's runs", async () => {
      await fake.emit("session_start");
      await fake.emit("agent_start");
      await fake.emit("agent_settled"); // runs = 1
      const sent = await ctlRequest(sock, { op: "send", text: "x", msgId: "m1" });
      const st = await ctlRequest(sock, { op: "status", msgId: "m1" });
      expect(st).toMatchObject({ ok: true, state: "idle", runs: 1 });
      expect(st).toMatchObject({
        msg: { id: "m1", accepted: true, runs: (sent as { runs?: number }).runs },
      });
      const at = (st as { msg?: { at?: number } }).msg?.at;
      expect(typeof at).toBe("number");
    });

    it("an unknown msgId is accepted:false; a plain status has no msg", async () => {
      await fake.emit("session_start");
      expect(await ctlRequest(sock, { op: "status", msgId: "nope" })).toMatchObject({
        msg: { id: "nope", accepted: false },
      });
      const plain = await ctlRequest(sock, { op: "status" });
      expect(plain).not.toHaveProperty("msg");
    });

    it("a send that fails is not remembered", async () => {
      await fake.emit("session_start");
      fake.sendUserMessage.mockRejectedValueOnce(new Error("boom"));
      expect(await ctlRequest(sock, { op: "send", text: "x", msgId: "bad" })).toMatchObject({
        ok: false,
      });
      expect(await ctlRequest(sock, { op: "status", msgId: "bad" })).toMatchObject({
        msg: { accepted: false },
      });
    });

    it("remembers the last CTL_MSGID_MEMORY msgIds; the 65th evicts the first", async () => {
      await fake.emit("session_start");
      expect(CTL_MSGID_MEMORY).toBe(64);
      for (let i = 0; i < CTL_MSGID_MEMORY + 1; i++) {
        await ctlRequest(sock, { op: "send", text: "t", msgId: `id-${i}` });
      }
      expect(await ctlRequest(sock, { op: "status", msgId: "id-0" })).toMatchObject({
        msg: { accepted: false },
      });
      expect(await ctlRequest(sock, { op: "status", msgId: "id-1" })).toMatchObject({
        msg: { accepted: true },
      });
      expect(await ctlRequest(sock, { op: "status", msgId: "id-64" })).toMatchObject({
        msg: { accepted: true },
      });
    });

    it("rejects an invalid msgId before any side effect", async () => {
      await fake.emit("session_start");
      for (const bad of ["", "x".repeat(65), 7, null]) {
        const r = await ctlRequest(sock, { op: "send", text: "t", msgId: bad as never });
        expect(r).toMatchObject({ ok: false, error: "msgId must be a string of 1-64 characters" });
      }
      expect(await ctlRequest(sock, { op: "status", msgId: "x".repeat(65) })).toMatchObject({
        ok: false,
      });
      expect(fake.sendUserMessage).not.toHaveBeenCalled();
      // The limit itself is fine.
      expect(
        await ctlRequest(sock, { op: "send", text: "t", msgId: "x".repeat(64) }),
      ).toMatchObject({ ok: true });
    });

    it("interrupt with msgId is remembered with its wait baseline", async () => {
      await fake.emit("session_start");
      const r = await ctlRequest(sock, { op: "interrupt", text: "go", msgId: "i1" });
      expect(await ctlRequest(sock, { op: "status", msgId: "i1" })).toMatchObject({
        msg: { accepted: true, runs: (r as { runs?: number }).runs },
      });
    });

    it("an interrupt that times out is not remembered", async () => {
      await fake.emit("session_start");
      await fake.emit("agent_start");
      fake.ctx.idle = false; // abort never settles
      const r = await ctlRequest(sock, { op: "interrupt", text: "x", msgId: "i2", timeoutMs: 30 });
      expect(r).toMatchObject({ ok: false, error: "timeout" });
      expect(await ctlRequest(sock, { op: "status", msgId: "i2" })).toMatchObject({
        msg: { accepted: false },
      });
    });

    it("wait with a wrong incarnation refuses at once; the right one waits as before", async () => {
      await fake.emit("session_start");
      const inc = incarnationOf(await ctlRequest(sock, { op: "status" }));
      // Mismatch wins even over an already-settled run and over a pending wait.
      await fake.emit("agent_start");
      await fake.emit("agent_settled");
      const bad = await ctlRequest(sock, { op: "wait", afterRuns: 0, incarnation: "old-proc" });
      expect(bad).toEqual({ v: 1, ok: false, error: INCARNATION_MISMATCH, incarnation: inc });
      expect(INCARNATION_MISMATCH).toBe("incarnation mismatch");
      expect(await ctlRequest(sock, { op: "wait", afterRuns: 0, incarnation: inc })).toMatchObject({
        ok: true,
        ended: "settled",
      });
    });
  });

  describe("expectIncarnation", () => {
    it("send/fresh naming another incarnation are refused before acting; the right one (or none) goes through", async () => {
      await fake.emit("session_start");
      const hello = await ctlRequest(sock, { op: "hello" });
      const inc = hello.ok ? hello.incarnation : undefined;
      expect(typeof inc).toBe("string");
      for (const op of ["send", "fresh"] as const) {
        const bad = await ctlRequest(sock, {
          op,
          text: "x",
          msgId: `bad-${op}`,
          expectIncarnation: "old-proc",
        });
        expect(bad).toEqual({ v: 1, ok: false, error: INCARNATION_MISMATCH, incarnation: inc });
      }
      expect(fake.sendUserMessage).not.toHaveBeenCalled();
      expect(await ctlRequest(sock, { op: "status", msgId: "bad-send" })).toMatchObject({
        msg: { accepted: false },
      });
      expect(
        await ctlRequest(sock, { op: "send", text: "ok", msgId: "s1", expectIncarnation: inc }),
      ).toMatchObject({ ok: true });
      expect(await ctlRequest(sock, { op: "send", text: "ok2" })).toMatchObject({ ok: true });
      expect(fake.sendUserMessage).toHaveBeenCalledTimes(2);
    });
  });

  describe("expectIncarnation on command and interrupt (rr_fix_r3_fence)", () => {
    it("a mismatch is refused before anything is dispatched, aborted or queued; the right one (or none) goes through", async () => {
      await fake.emit("session_start");
      const inc = incarnationOf(await ctlRequest(sock, { op: "hello" }));
      const mismatch = { v: 1, ok: false, error: INCARNATION_MISMATCH, incarnation: inc };
      expect(
        await ctlRequest(sock, { op: "command", name: "new", expectIncarnation: "old-proc" }),
      ).toEqual(mismatch);
      expect(
        await ctlRequest(sock, {
          op: "interrupt",
          text: "x",
          msgId: "bad-int",
          expectIncarnation: "old-proc",
        }),
      ).toEqual(mismatch);
      expect(fake.sendUserMessage).not.toHaveBeenCalled();
      expect(fake.ctx.abort).not.toHaveBeenCalled();
      expect(await ctlRequest(sock, { op: "status", msgId: "bad-int" })).toMatchObject({
        msg: { accepted: false },
      });
      expect(
        await ctlRequest(sock, { op: "interrupt", text: "ok", expectIncarnation: inc }),
      ).toMatchObject({ ok: true });
      expect(fake.sendUserMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe("fresh msgId receipt", () => {
    it("is remembered once the fresh run started (reply), and not when it fails", async () => {
      await fake.emit("session_start");
      // A failing fresh: the trigger throws, nothing lands.
      fake.sendUserMessage.mockRejectedValueOnce(new Error("no command"));
      const failed = await ctlRequest(sock, { op: "fresh", text: "x", msgId: "f0" });
      expect(failed).toMatchObject({ ok: false });
      expect(await ctlRequest(sock, { op: "status", msgId: "f0" })).toMatchObject({
        msg: { accepted: false },
      });
      // Landing: agent_start while armed settles ok, which records the receipt.
      fake.sendUserMessage.mockImplementationOnce(async () => {
        const cmd = fake.commands.get(FRESH_COMMAND);
        void cmd?.handler("", {
          ...fake.ctx,
          reload: async () => {},
          compact: () => {},
          newSession: async (o) => {
            await o?.withSession?.({
              ...fake.ctx,
              sendUserMessage: async () => {
                fake.ctx.idle = false;
                await fake.emit("agent_start");
              },
            });
            return { cancelled: false };
          },
        });
      });
      const ok = await ctlRequest(sock, { op: "fresh", text: "x", msgId: "f1" });
      expect(ok).toMatchObject({ ok: true, state: "busy" });
      expect(await ctlRequest(sock, { op: "status", msgId: "f1" })).toMatchObject({
        msg: { accepted: true, runs: (ok as { runs?: number }).runs },
      });
    });
  });

  it("rejects an unknown op and bad json without dying", async () => {
    await fake.emit("session_start");
    const err = await ctlRequest(sock, { op: "nope" } as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CtlUnknownOpError);
    expect(err).toMatchObject({ op: "nope", ops: [...CTL_OPS] });
    expect(await ctlRequest(sock, { op: "status" })).toMatchObject({ ok: true });
  });

  it("session_shutdown for a new session keeps the socket", async () => {
    await fake.emit("session_start");
    await fake.emit("session_shutdown", { reason: "new" });
    expect(existsSync(sock)).toBe(true);
  });

  it("session_shutdown removes the socket and is idempotent", async () => {
    await fake.emit("session_start");
    expect(existsSync(sock)).toBe(true);
    await fake.emit("session_shutdown");
    expect(existsSync(sock)).toBe(false);
    await fake.emit("session_shutdown");
  });

  describe("socket ownership", () => {
    const SHARED = Symbol.for("mu.pi.ctl");
    type G = { [SHARED]?: unknown };
    /** A second pi process: its own process-global state, same MU_CTL_SOCK. */
    function otherPi(run?: MuRunner) {
      const g = globalThis as G;
      const mine = g[SHARED];
      g[SHARED] = new Map();
      const other = fakePi();
      muPi(other.pi, run);
      g[SHARED] = mine;
      return other;
    }
    let stderr: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    });
    afterEach(() => stderr.mockRestore());

    it("a second pi leaves a live socket alone, and its quit does not delete it", async () => {
      await fake.emit("session_start");
      const ino = statSync(sock).ino;
      const nested = otherPi();
      await nested.emit("session_start");
      expect(statSync(sock).ino).toBe(ino);
      expect(String(stderr.mock.calls.at(-1)?.[0])).toMatch(/served by another pi/);
      expect(await ctlRequest(sock, { op: "hello" })).toMatchObject({ ok: true });
      // The nested pi has no server: its agent events never reach the socket.
      await nested.emit("agent_start");
      expect(await ctlRequest(sock, { op: "status" })).toMatchObject({ state: "idle" });
      await nested.emit("session_shutdown", { reason: "quit" });
      expect(statSync(sock).ino).toBe(ino);
      expect(await ctlRequest(sock, { op: "hello" })).toMatchObject({ ok: true });
      // No temp names left behind in the socket dir.
      expect(readdirSync(dirname(sock))).toEqual(["a.sock"]);
    });

    it("@mu_pending: the pi serving the socket owns the pane; a nested pi never writes it", async () => {
      const keys = ["TMUX", "TMUX_PANE", "TERM_PROGRAM"] as const;
      process.env.TMUX = "/tmp/tmux-501/default,123,0";
      process.env.TMUX_PANE = "%7";
      const k = "TERM_PROGRAM";
      delete process.env[k];
      const seen: string[][] = [];
      const runner = async (argv: readonly string[]) => {
        if (argv[2] === "display") return "123\n";
        seen.push([...argv]);
        return "";
      };
      try {
        setPaneOptionRunnerForTests(runner);
        await fake.emit("session_start");
        await new Promise((r) => setImmediate(r));
        // The owner unsets a crashed predecessor's value at start.
        expect(seen.map((a) => a.slice(-2))).toEqual([["-u", "@mu_pending"]]);
        // A nested pi in the same pane (its own process: fresh module state).
        setPaneOptionRunnerForTests(runner);
        seen.splice(0);
        const nested = otherPi();
        await nested.emit("session_start");
        await new Promise((r) => setImmediate(r));
        await reportPendingPaneOption(2);
        await clearPendingPaneOption();
        await nested.emit("session_shutdown", { reason: "quit" });
        expect(seen).toEqual([]);
      } finally {
        setPaneOptionRunnerForTests(async () => undefined);
        for (const key of keys) delete process.env[key];
      }
    });

    it("mu/role: on Rex the pi serving the socket reports its role; a nested pi never does", async () => {
      const keys = ["TERM_PROGRAM", "REX_SESSION", "MU_ORCHESTRATOR"] as const;
      process.env.TERM_PROGRAM = "rex";
      process.env.REX_SESSION = "s1";
      process.env.MU_ORCHESTRATOR = "1";
      const written: string[] = [];
      try {
        setTtyWriterForTests((d) => written.push(d));
        await fake.emit("session_start");
        // The owner also clears a crashed predecessor's mu/delegates record.
        expect(written).toEqual([roleOsc("orchestrator"), delegatesOsc(0)]);
        // A nested pi in the same pane (its own process: fresh module state).
        resetPaneRoleForTests();
        resetDelegatesStatusForTests();
        written.splice(0);
        const nested = otherPi();
        await nested.emit("session_start");
        emitDelegatesStatus(1); // its own delegate: never the parent's record
        emitDelegatesStatus(0);
        await nested.emit("session_shutdown", { reason: "quit" });
        expect(written).toEqual([]);
      } finally {
        setTtyWriterForTests(() => {});
        resetPaneRoleForTests();
        resetDelegatesStatusForTests();
        for (const key of keys) delete process.env[key];
      }
    });

    it("mu/role: the owner clears it on shutdown and reports it again on the next session", async () => {
      const keys = ["TERM_PROGRAM", "REX_SESSION"] as const;
      process.env.TERM_PROGRAM = "rex";
      process.env.REX_SESSION = "s1";
      const written: string[] = [];
      try {
        setTtyWriterForTests((d) => written.push(d));
        await fake.emit("session_start");
        await fake.emit("session_shutdown", { reason: "new" });
        await fake.emit("session_start", { reason: "new" });
        expect(written).toEqual([roleOsc("worker"), roleOsc(undefined), roleOsc("worker")]);
      } finally {
        setTtyWriterForTests(() => {});
        resetPaneRoleForTests();
        for (const key of keys) delete process.env[key];
      }
    });

    it("mu/role: re-reported after a reload across a recreated runtime", async () => {
      const keys = ["TERM_PROGRAM", "REX_SESSION"] as const;
      process.env.TERM_PROGRAM = "rex";
      process.env.REX_SESSION = "s1";
      const written: string[] = [];
      try {
        setTtyWriterForTests((d) => written.push(d));
        await fake.emit("session_start");
        await fake.emit("session_shutdown", { reason: "reload" });
        const next = fakePi();
        muPi(next.pi);
        await next.emit("session_start", { reason: "reload" });
        expect(written).toEqual([roleOsc("worker"), roleOsc(undefined), roleOsc("worker")]);
        await next.emit("session_shutdown", { reason: "quit" });
      } finally {
        setTtyWriterForTests(() => {});
        resetPaneRoleForTests();
        for (const key of keys) delete process.env[key];
      }
    });

    it("mu/role: a pi with no UI (`pi -p`, json, rpc) never writes it, owner or not", async () => {
      const keys = ["TERM_PROGRAM", "REX_SESSION"] as const;
      process.env.TERM_PROGRAM = "rex";
      process.env.REX_SESSION = "s1";
      const written: string[] = [];
      try {
        setTtyWriterForTests((d) => written.push(d));
        const modes = [
          { hasUI: false, mode: "print" },
          { hasUI: false, mode: "json" },
          { hasUI: true, mode: "rpc" },
        ];
        // The pi serving the socket: its first bind and each session after.
        for (const ui of modes) {
          Object.assign(fake.ctx, ui);
          await fake.emit("session_start", { reason: "new" });
          await fake.emit("session_shutdown", { reason: "new" });
          expect(written, `owner ${ui.mode}`).toEqual([]);
        }
        // A pi with no MU_CTL_SOCK (its own process: fresh module state).
        const key = "MU_CTL_SOCK";
        delete process.env[key];
        for (const ui of modes) {
          resetPaneRoleForTests();
          const p = fakePi();
          muPi(p.pi);
          Object.assign(p.ctx, ui);
          await p.emit("session_start");
          await p.emit("session_shutdown", { reason: "quit" });
          expect(written, `no socket ${ui.mode}`).toEqual([]);
        }
      } finally {
        setTtyWriterForTests(() => {});
        resetPaneRoleForTests();
        for (const key of keys) delete process.env[key];
        process.env.MU_CTL_SOCK = sock;
      }
    });

    it("@mu_pending: in an unmanaged pane, a pi with no UI (`pi -p`, json, rpc) never writes it", async () => {
      const keys = ["TMUX", "TMUX_PANE", "TERM_PROGRAM", "MU_CTL_SOCK"] as const;
      for (const key of keys) delete process.env[key];
      process.env.TMUX = "/tmp/tmux-501/default,123,0";
      process.env.TMUX_PANE = "%7";
      const seen: string[][] = [];
      const runner = async (argv: readonly string[]) => {
        if (argv[2] === "display") return "123\n";
        seen.push([...argv]);
        return "";
      };
      try {
        // The human's interactive pi owns the pane: it unsets at start.
        setPaneOptionRunnerForTests(runner);
        const human = fakePi();
        muPi(human.pi);
        Object.assign(human.ctx, { hasUI: true, mode: "tui" });
        await human.emit("session_start");
        await new Promise((r) => setImmediate(r));
        expect(seen.map((a) => a.slice(-2))).toEqual([["-u", "@mu_pending"]]);
        // A nested headless pi in the same pane (its own process: fresh module state).
        for (const ui of [
          { hasUI: false, mode: "print" },
          { hasUI: false, mode: "json" },
          { hasUI: true, mode: "rpc" },
        ]) {
          setPaneOptionRunnerForTests(runner);
          seen.splice(0);
          const nested = fakePi();
          muPi(nested.pi);
          Object.assign(nested.ctx, ui);
          await nested.emit("session_start");
          await new Promise((r) => setImmediate(r));
          await reportPendingPaneOption(2);
          await clearPendingPaneOption();
          await nested.emit("session_shutdown", { reason: "quit" });
          expect(seen, ui.mode).toEqual([]);
        }
      } finally {
        setPaneOptionRunnerForTests(async () => undefined);
        for (const key of keys) delete process.env[key];
        process.env.MU_CTL_SOCK = sock;
      }
    });

    /** A mu that says the parent agent owns an IN_PROGRESS task, and whose settle wait fires. */
    const busyMu = () =>
      vi.fn<MuRunner>(async (args) => {
        const [noun, verb] = args;
        if (noun === "task" && verb === "owned-by")
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { items: [{ id: "t1", status: "IN_PROGRESS" }] },
              next: null,
            }),
            stderr: "",
          };
        const okDoc = (data: unknown) => ({
          code: 0,
          stdout: JSON.stringify({ ok: true, data, next: null }),
          stderr: "",
        });
        if (noun === "state") return okDoc({ workstreams: [] });
        if (noun === "wait") return okDoc({ firing: { kind: "closed" }, exit: 0 });
        return { code: 0, stdout: "", stderr: "" };
      });
    /** Run one prompt: input, then settle in a pi session; the settle results. */
    async function prompt(p: ReturnType<typeof fakePi>, ctx: object = p.ctx) {
      for (const h of p.handlers.get("input") ?? []) await h({ type: "input" }, p.ctx);
      const session = {
        sessionManager: { getSessionFile: () => undefined, getSessionId: () => "s1" },
      };
      const out: unknown[] = [];
      for (const h of p.handlers.get("agent_before_settle") ?? [])
        out.push(
          await h({ type: "agent_before_settle", outcome: "completed" }, {
            ...session,
            ...ctx,
          } as MuPiContext),
        );
      return out.filter((r) => r !== undefined);
    }
    const types = (rs: unknown[]) =>
      rs.flatMap((r) =>
        (r as { entries: { customType: string }[] }).entries.map((e) => e.customType),
      );

    it("a nested pi (socket already live) gets no close or keep-driving nudge", async () => {
      await fake.emit("session_start");
      const run = busyMu();
      const nested = otherPi(run);
      await nested.emit("session_start");
      expect(await prompt(nested)).toEqual([]);
      expect(run).not.toHaveBeenCalled();
      expect(String(stderr.mock.calls.at(-1)?.[0])).toMatch(/nested pi: mu agent features off/);
    });

    /** Another runtime in THIS process (pi's /reload re-runs the factory). */
    function samePi(run: MuRunner) {
      const p = fakePi();
      muPi(p.pi, run);
      return p;
    }

    it("the agent pi (binds the socket) keeps its nudges, also after reload", async () => {
      const run = busyMu();
      const agent = samePi(run);
      await agent.emit("session_start");
      const all = ["mu-close-task", "mu-keep-driving"];
      expect(types(await prompt(agent)).sort()).toEqual(all);
      await agent.emit("session_shutdown", { reason: "reload" });
      const reloaded = samePi(run);
      await reloaded.emit("session_start", { reason: "reload" });
      expect(types(await prompt(reloaded)).sort()).toEqual(all);
    });

    it("a pi with no MU_CTL_SOCK (orchestrator) keeps both nudges", async () => {
      const key = "MU_CTL_SOCK";
      delete process.env[key];
      const orch = samePi(busyMu());
      await orch.emit("session_start");
      const all = ["mu-close-task", "mu-keep-driving"];
      expect(types(await prompt(orch, { ...orch.ctx, hasUI: true })).sort()).toEqual(all);
    });

    it("a plain pi (no MU_CTL_SOCK, no MU_AGENT_NAME) keeps keep-driving", async () => {
      for (const k of ["MU_CTL_SOCK", "MU_AGENT_NAME"]) delete process.env[k];
      const run = busyMu();
      const plain = samePi(run);
      await plain.emit("session_start");
      const rs = await prompt(plain, { ...plain.ctx, hasUI: true });
      expect(types(rs).sort()).toEqual(["mu-keep-driving"]);
    });

    it("no UI (pi -p, json): no close nudge, keep-driving stays", async () => {
      const agent = samePi(busyMu());
      await agent.emit("session_start");
      const rs = await prompt(agent, { ...agent.ctx, hasUI: false, mode: "print" });
      expect(types(rs)).toEqual(["mu-keep-driving"]);
    });

    it("session_start rebinds a server whose socket file was deleted", async () => {
      await fake.emit("session_start");
      await fake.emit("agent_start");
      rmSync(sock);
      await fake.emit("session_start", { reason: "reload" });
      // Same process-global state: the run in flight is still reported.
      expect(await ctlRequest(sock, { op: "status" })).toMatchObject({ state: "busy" });
    });

    it("quit leaves a path another pi took over", async () => {
      await fake.emit("session_start");
      rmSync(sock);
      const other = otherPi();
      await other.emit("session_start");
      const ino = statSync(sock).ino;
      await fake.emit("session_shutdown", { reason: "quit" });
      expect(statSync(sock).ino).toBe(ino);
      expect(await ctlRequest(sock, { op: "hello" })).toMatchObject({ ok: true });
      await other.emit("session_shutdown", { reason: "quit" });
      expect(existsSync(sock)).toBe(false);
    });

    it("takes over a stale socket file nobody serves", async () => {
      mkdirSync(dirname(sock), { recursive: true });
      const dead = createServer();
      await new Promise<void>((r) => dead.listen(sock, r));
      // Close without libuv's unlink: keep the file, drop the listener.
      const ino = statSync(sock).ino;
      const keep = join(dir, "keep");
      rmSync(keep, { force: true });
      linkSync(sock, keep);
      await new Promise<void>((r) => dead.close(() => r()));
      renameSync(keep, sock);
      expect(statSync(sock).ino).toBe(ino);
      // Hold the stale file's inode alive under another name: Linux hands a freed
      // inode number straight to the next file, so a takeover could keep the number.
      const held = join(dir, "held");
      rmSync(held, { force: true });
      linkSync(sock, held);
      await fake.emit("session_start");
      expect(statSync(sock).ino).not.toBe(ino);
      expect(await ctlRequest(sock, { op: "hello" })).toMatchObject({ ok: true });
    });
  });

  describe("fresh", () => {
    /**
     * Wire the fake like pi: sendUserMessage("/mu-fresh") runs the command;
     * newSession replaces the runtime (shutdown reason new, factory re-run,
     * session_start) and calls withSession, whose send starts a run.
     */
    function wirePi(opts: { startRun?: boolean } = {}) {
      const prompts: string[] = [];
      let current = fake;
      fake.sendUserMessage.mockImplementation(async (text: string) => {
        if (text !== `/${FRESH_COMMAND}`) return;
        const cmd = current.commands.get(FRESH_COMMAND);
        if (!cmd) throw new Error("command not registered");
        const cctx: MuPiCommandContext = {
          ...current.ctx,
          reload: async () => {},
          compact: () => {},
          newSession: async (o) => {
            await current.emit("session_shutdown", { reason: "new" });
            const next = fakePi();
            next.sendUserMessage.mockImplementation(
              fake.sendUserMessage.getMockImplementation() ?? (async () => {}),
            );
            muPi(next.pi);
            current = next;
            await next.emit("session_start", { reason: "new" });
            await o?.withSession?.({
              ...next.ctx,
              sendUserMessage: async (t: string) => {
                prompts.push(t);
                if (opts.startRun !== false) {
                  next.ctx.idle = false;
                  await next.emit("agent_start");
                }
              },
            });
            return { cancelled: false };
          },
        };
        void cmd.handler("", cctx);
      });
      return { prompts, now: () => current };
    }

    afterEach(async () => {
      // The replaced runtimes share one server; quit tears it down.
      await fake.emit("session_shutdown", { reason: "quit" });
    });

    it("registers the internal command and triggers it with expandPromptTemplates", async () => {
      await fake.emit("session_start");
      const w = wirePi();
      expect(fake.commands.has(FRESH_COMMAND)).toBe(true);
      const r = await ctlRequest(sock, { op: "fresh", text: "hello" });
      expect(fake.sendUserMessage).toHaveBeenCalledWith(`/${FRESH_COMMAND}`, {
        expandPromptTemplates: true,
      });
      expect(w.prompts).toEqual(["hello"]);
      // Replied once the NEW session's run started.
      expect(r).toMatchObject({ v: 1, ok: true, state: "busy" });
    });

    it("keeps the socket across the session swap and serves the new runtime", async () => {
      await fake.emit("session_start");
      const w = wirePi();
      await ctlRequest(sock, { op: "fresh", text: "a" });
      expect(existsSync(sock)).toBe(true);
      await w.now().emit("agent_settled");
      expect(await ctlRequest(sock, { op: "status" })).toMatchObject({ state: "idle", runs: 1 });
      w.now().ctx.idle = true;
      await ctlRequest(sock, { op: "fresh", text: "b" });
      expect(w.prompts).toEqual(["a", "b"]);
    });

    it("refuses while busy unless force", async () => {
      await fake.emit("session_start");
      const w = wirePi();
      fake.ctx.idle = false;
      await fake.emit("agent_start");
      expect(await ctlRequest(sock, { op: "fresh", text: "x" })).toEqual({
        v: 1,
        ok: false,
        error: "busy",
      });
      expect(w.prompts).toEqual([]);
      expect(await ctlRequest(sock, { op: "fresh", text: "y", force: true })).toMatchObject({
        ok: true,
      });
      expect(w.prompts).toEqual(["y"]);
    });

    it("replies ok when the send resolves without a run", async () => {
      await fake.emit("session_start");
      const w = wirePi({ startRun: false });
      expect(await ctlRequest(sock, { op: "fresh", text: "z" })).toMatchObject({ ok: true });
      expect(w.prompts).toEqual(["z"]);
    });

    it("a fresh that times out inside newSession never sends its prompt", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await fake.emit("session_start");
        const prompts: string[] = [];
        let release: (() => void) | undefined;
        fake.sendUserMessage.mockImplementation(async (text: string) => {
          if (text !== `/${FRESH_COMMAND}`) return;
          const cctx = {
            ...fake.ctx,
            reload: async () => {},
            compact: () => {},
            newSession: async (o) => {
              await new Promise<void>((r) => {
                release = r;
              });
              await o?.withSession?.({
                ...fake.ctx,
                sendUserMessage: async (t: string) => {
                  prompts.push(t);
                },
              });
              return { cancelled: false };
            },
          } as MuPiCommandContext;
          void fake.commands.get(FRESH_COMMAND)?.handler("", cctx);
        });
        const reply = ctlRequest(sock, { op: "fresh", text: "late" });
        for (let i = 0; i < 200 && !release; i++) await new Promise((r) => setImmediate(r));
        await vi.advanceTimersByTimeAsync(FRESH_TIMEOUT_MS);
        const r = await reply;
        expect(r).toMatchObject({ ok: false });
        expect(r.ok ? "" : r.error).toMatch(/^fresh timed out/);
        release?.();
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
        expect(prompts).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("the command typed by hand with nothing queued is a no-op", async () => {
      await fake.emit("session_start");
      const cmd = fake.commands.get(FRESH_COMMAND);
      const newSession = vi.fn();
      await cmd?.handler("", { ...fake.ctx, newSession } as unknown as MuPiCommandContext);
      expect(newSession).not.toHaveBeenCalled();
    });
  });

  describe("command", () => {
    /**
     * Wire the fake like pi: sendUserMessage("/mu-<name>") runs that
     * command with a command context whose reload / compact / newSession
     * behave like pi's (reload re-runs the factory, then session_start
     * reason reload; compact emits session_before_compact or errors).
     */
    function wirePi(opts: { compactError?: string; reloadRefuses?: boolean } = {}) {
      const calls: string[] = [];
      let current = fake;
      const impl = async (text: string) => {
        const cmd = [...current.commands.entries()].find(([n]) => text === `/${n}`)?.[1];
        if (!cmd) return;
        const cctx: MuPiCommandContext = {
          ...current.ctx,
          newSession: async () => {
            calls.push("newSession");
            await current.emit("session_shutdown", { reason: "new" });
            const next = fakePi();
            next.sendUserMessage.mockImplementation(impl);
            muPi(next.pi);
            current = next;
            await next.emit("session_start", { reason: "new" });
            return { cancelled: false };
          },
          reload: async () => {
            calls.push("reload");
            if (opts.reloadRefuses) return;
            await current.emit("session_shutdown", { reason: "reload" });
            const next = fakePi();
            next.sendUserMessage.mockImplementation(impl);
            muPi(next.pi);
            current = next;
            await next.emit("session_start", { reason: "reload" });
          },
          compact: (o) => {
            calls.push(`compact:${o?.customInstructions ?? ""}`);
            void (async () => {
              if (opts.compactError) {
                o?.onError?.(new Error(opts.compactError));
                return;
              }
              await current.emit("session_before_compact");
            })();
          },
        };
        void cmd.handler("", cctx);
      };
      fake.sendUserMessage.mockImplementation(impl);
      return { calls, now: () => current };
    }

    afterEach(async () => {
      await fake.emit("session_shutdown", { reason: "quit" });
    });

    it("registers mu-new / mu-reload / mu-compact and dispatches them with expandPromptTemplates", async () => {
      await fake.emit("session_start");
      wirePi();
      for (const n of ["new", "reload", "compact"] as const) {
        expect(fake.commands.has(commandName(n))).toBe(true);
      }
      await ctlRequest(sock, { op: "command", name: "reload" });
      expect(fake.sendUserMessage).toHaveBeenCalledWith("/mu-reload", {
        expandPromptTemplates: true,
      });
    });

    it("new: ctx.newSession, replies ok, socket survives", async () => {
      await fake.emit("session_start");
      const w = wirePi();
      expect(await ctlRequest(sock, { op: "command", name: "new" })).toMatchObject({
        v: 1,
        ok: true,
      });
      expect(w.calls).toEqual(["newSession"]);
      expect(await ctlRequest(sock, { op: "status" })).toMatchObject({ ok: true });
    });

    it("reload: ctx.reload, replies after session_start reason reload", async () => {
      await fake.emit("session_start");
      const w = wirePi();
      expect(await ctlRequest(sock, { op: "command", name: "reload" })).toMatchObject({ ok: true });
      expect(w.calls).toEqual(["reload"]);
      expect(await ctlRequest(sock, { op: "hello" })).toMatchObject({ ok: true });
    });

    it("reload that pi refuses quietly replies an error", async () => {
      await fake.emit("session_start");
      wirePi({ reloadRefuses: true });
      expect(await ctlRequest(sock, { op: "command", name: "reload" })).toMatchObject({
        ok: false,
        error: expect.stringContaining("did not reload"),
      });
    });

    it("compact: passes instructions, replies when compaction starts", async () => {
      await fake.emit("session_start");
      const w = wirePi();
      expect(
        await ctlRequest(sock, { op: "command", name: "compact", instructions: "keep the API" }),
      ).toMatchObject({ ok: true });
      expect(w.calls).toEqual(["compact:keep the API"]);
    });

    it("compact: pi's error (Nothing to compact) is the reply", async () => {
      await fake.emit("session_start");
      wirePi({ compactError: "Nothing to compact (session too small)" });
      expect(await ctlRequest(sock, { op: "command", name: "compact" })).toEqual({
        v: 1,
        ok: false,
        error: "Nothing to compact (session too small)",
      });
    });

    it("refuses while busy unless force", async () => {
      await fake.emit("session_start");
      const w = wirePi();
      fake.ctx.idle = false;
      await fake.emit("agent_start");
      expect(await ctlRequest(sock, { op: "command", name: "new" })).toEqual({
        v: 1,
        ok: false,
        error: "busy",
      });
      expect(w.calls).toEqual([]);
      expect(await ctlRequest(sock, { op: "command", name: "new", force: true })).toMatchObject({
        ok: true,
      });
      expect(w.calls).toEqual(["newSession"]);
    });

    it("rejects an unknown command name", async () => {
      await fake.emit("session_start");
      wirePi();
      expect(await ctlRequest(sock, { op: "command", name: "tree" } as never)).toMatchObject({
        ok: false,
        error: "command must be one of new, reload, compact",
      });
    });

    it("the command typed by hand with nothing queued is a no-op", async () => {
      await fake.emit("session_start");
      const cmd = fake.commands.get(commandName("reload"));
      const reload = vi.fn();
      await cmd?.handler("", { ...fake.ctx, reload } as unknown as MuPiCommandContext);
      expect(reload).not.toHaveBeenCalled();
    });
  });
});

describe("recipe prompt templates", () => {
  it("registers no resources_discover handler (the package manifest ships prompts)", () => {
    expect(fake.handlers.get("resources_discover") ?? []).toHaveLength(0);
  });

  // pi parses the frontmatter as YAML: an unquoted value containing
  // ": " is a nested mapping, and pi drops the template (it did).
  it("every template's frontmatter values are YAML-safe", () => {
    const root = join(import.meta.dirname, "..");
    for (const f of readdirSync(join(root, "prompts"))) {
      const text = readFileSync(join(root, "prompts", f), "utf8");
      const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1];
      expect(front, f).toBeDefined();
      for (const line of (front ?? "").split("\n")) {
        const value = line.slice(line.indexOf(":") + 1).trim();
        const quoted = value.startsWith('"') && value.endsWith('"');
        expect(quoted || !value.includes(": "), `${f}: ${line}`).toBe(true);
      }
    }
  });

  // Same trap for the skill: an unquoted `description:` containing ": "
  // made pi report "Nested mappings are not allowed" and drop mu (3.8.0).
  it("the mu skill's frontmatter values are YAML-safe", () => {
    const root = join(import.meta.dirname, "..");
    const text = readFileSync(join(root, "skills", "mu", "SKILL.md"), "utf8");
    const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1];
    expect(front).toBeDefined();
    for (const line of (front ?? "").split("\n")) {
      if (/^\s/.test(line)) continue; // continuation of a block scalar
      const value = line.slice(line.indexOf(":") + 1).trim();
      const safe =
        (value.startsWith('"') && value.endsWith('"')) ||
        /^[>|][-+]?$/.test(value) ||
        !value.includes(": ");
      expect(safe, line).toBe(true);
    }
  });

  it("every template points at a recipe that exists", () => {
    const root = join(import.meta.dirname, "..");
    for (const f of readdirSync(join(root, "prompts"))) {
      const text = readFileSync(join(root, "prompts", f), "utf8");
      const m = /recipes\/([a-z-]+\.md)/.exec(text);
      expect(m, f).not.toBeNull();
      expect(existsSync(join(root, "skills", "mu", "recipes", m?.[1] ?? "")), f).toBe(true);
    }
  });
});
