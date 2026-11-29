// The extension's `navigate` op: pi's ctx.navigateTree (in-session branch
// move, no summary) through an internal command, optionally followed by a
// prompt on the new branch. Same command-dispatch pattern as `fresh`.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import muPi, {
  type MuPiCommandContext,
  type MuPiContext,
  NAVIGATE_COMMAND,
} from "../extension/mu-pi.js";
import { ctlRequest } from "../src/ctl/client.js";
import { CTL_OPS, INCARNATION_MISMATCH } from "../src/ctl/protocol.js";

type Handler = (event: unknown, ctx: MuPiContext) => unknown;
type Command = { handler: (a: string, c: MuPiCommandContext) => Promise<void> };

const ENTRIES = new Set(["u1", "a1", "u2", "a2"]);

function fakePi(opts: { rejectSend?: boolean } = {}) {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Command>();
  const calls: string[] = [];
  const editor = { text: "" };
  const ctx = {
    idle: true,
    isIdle: () => ctx.idle,
    hasPendingMessages: () => false,
    abort: vi.fn(),
    sessionManager: {
      getSessionFile: () => "/tmp/s.jsonl",
      getEntry: (id: string) => (ENTRIES.has(id) ? { id } : undefined),
    },
    ui: {
      notify: vi.fn(),
      getEditorText: () => editor.text,
      setEditorText: (t: string) => {
        editor.text = t;
      },
    },
  };
  const navigateTree = vi.fn(
    async (id: string, _o?: { summarize?: boolean }): Promise<{ cancelled: boolean }> => {
      calls.push(`navigate ${id}`);
      // pi restores a user message's text into an empty editor.
      if (id.startsWith("u") && editor.text === "") editor.text = `prompt of ${id}`;
      return { cancelled: false };
    },
  );
  const emit = async (event: string, extra: Record<string, unknown> = {}) => {
    for (const h of handlers.get(event) ?? []) await h({ type: event, ...extra }, ctx);
  };
  const sendUserMessage = vi.fn(async (text: string, _o?: unknown) => {
    if (text === `/${NAVIGATE_COMMAND}`) {
      const cmd = commands.get(NAVIGATE_COMMAND);
      if (!cmd) throw new Error("command not registered");
      const cctx = {
        ...ctx,
        navigateTree,
        newSession: async () => ({ cancelled: false }),
        reload: async () => {},
        compact: () => {},
      } as MuPiCommandContext;
      void cmd.handler("", cctx);
      return;
    }
    calls.push(`prompt ${text}`);
    if (opts.rejectSend) throw new Error("no model");
    ctx.idle = false;
    await emit("agent_start");
  });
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
  return { pi, ctx, emit, calls, editor, navigateTree, commands, sendUserMessage };
}

let dir: string;
let sock: string;
let fake: ReturnType<typeof fakePi>;

async function start(opts: { rejectSend?: boolean } = {}) {
  fake = fakePi(opts);
  muPi(fake.pi as never);
  await fake.emit("session_start");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mupin-"));
  sock = join(dir, "a.sock");
  process.env.MU_CTL_SOCK = sock;
  process.env.MU_MANAGED_AGENT = "1";
});

afterEach(async () => {
  await fake.emit("session_shutdown");
  for (const k of ["MU_CTL_SOCK", "MU_MANAGED_AGENT"]) delete process.env[k];
  rmSync(dir, { recursive: true, force: true });
});

describe("navigate op", () => {
  it("is a protocol op with its own internal command", async () => {
    await start();
    expect(CTL_OPS).toContain("navigate");
    expect(fake.commands.has(NAVIGATE_COMMAND)).toBe(true);
  });

  it("moves the leaf with navigateTree (no summary) and sends nothing", async () => {
    await start();
    const r = await ctlRequest(sock, { op: "navigate", entryId: "a1" });
    expect(r).toMatchObject({ v: 1, ok: true, state: "idle" });
    expect(fake.navigateTree).toHaveBeenCalledWith("a1", { summarize: false });
    expect(fake.sendUserMessage).toHaveBeenCalledWith(`/${NAVIGATE_COMMAND}`, {
      expandPromptTemplates: true,
    });
    expect(fake.calls).toEqual(["navigate a1"]);
  });

  it("keeps the prompt pi restores when navigating to a user message without text", async () => {
    await start();
    await ctlRequest(sock, { op: "navigate", entryId: "u2" });
    expect(fake.editor.text).toBe("prompt of u2");
  });

  it("with text: navigates, clears the restored prompt, then sends; replies once the run started", async () => {
    await start();
    const r = await ctlRequest(sock, { op: "navigate", entryId: "u2", text: "try again" });
    expect(r).toMatchObject({ ok: true, state: "busy", runs: 0 });
    expect(fake.calls).toEqual(["navigate u2", "prompt try again"]);
    expect(fake.editor.text).toBe("");
  });

  it("with text: leaves the editor alone when the human had typed into it", async () => {
    await start();
    fake.editor.text = "draft";
    await ctlRequest(sock, { op: "navigate", entryId: "u2", text: "go" });
    expect(fake.editor.text).toBe("draft");
  });

  it("with text: a send pi refuses fails, naming the move that did happen", async () => {
    await start({ rejectSend: true });
    const r = await ctlRequest(sock, { op: "navigate", entryId: "a2", text: "go" });
    expect(r).toMatchObject({
      ok: false,
      error: "moved to entry a2, but the text was not sent: no model",
    });
    expect(fake.calls).toEqual(["navigate a2", "prompt go"]);
  });

  it("refuses while busy (pi's navigateTree rejects mid-run), touching nothing", async () => {
    await start();
    fake.ctx.idle = false;
    await fake.emit("agent_start");
    expect(await ctlRequest(sock, { op: "navigate", entryId: "a1", text: "x" })).toEqual({
      v: 1,
      ok: false,
      error: "busy",
    });
    expect(fake.calls).toEqual([]);
    expect(fake.sendUserMessage).not.toHaveBeenCalled();
  });

  it("refuses an entry the session does not have, before dispatching", async () => {
    await start();
    expect(await ctlRequest(sock, { op: "navigate", entryId: "nope", text: "x" })).toEqual({
      v: 1,
      ok: false,
      error: "entry nope not found",
    });
    expect(fake.sendUserMessage).not.toHaveBeenCalled();
  });

  it("refuses a missing or null entryId, and summarize", async () => {
    await start();
    for (const req of [
      { op: "navigate" },
      { op: "navigate", entryId: null },
      { op: "navigate", entryId: "" },
    ]) {
      const r = await ctlRequest(sock, req as never);
      expect(r).toMatchObject({ ok: false });
      expect(r.ok ? "" : r.error).toMatch(/entryId/);
    }
    const s = await ctlRequest(sock, { op: "navigate", entryId: "a1", summarize: true } as never);
    expect(s).toMatchObject({ ok: false, error: "navigate does not summarize" });
    expect(fake.navigateTree).not.toHaveBeenCalled();
  });

  it("a rejected or cancelled navigation fails and sends no text", async () => {
    await start();
    fake.navigateTree.mockRejectedValueOnce(new Error("Entry a1 not found"));
    expect(await ctlRequest(sock, { op: "navigate", entryId: "a1", text: "x" })).toMatchObject({
      ok: false,
      error: "Entry a1 not found",
    });
    fake.navigateTree.mockResolvedValueOnce({ cancelled: true });
    expect(await ctlRequest(sock, { op: "navigate", entryId: "a1", text: "x" })).toMatchObject({
      ok: false,
      error: "navigation was cancelled",
    });
    expect(fake.calls).toEqual([]);
  });

  it("honours expectIncarnation before acting", async () => {
    await start();
    const r = await ctlRequest(sock, {
      op: "navigate",
      entryId: "a1",
      expectIncarnation: "someone-else",
    });
    expect(r).toMatchObject({ ok: false, error: INCARNATION_MISMATCH });
    expect(fake.navigateTree).not.toHaveBeenCalled();
  });

  it("remembers a msgId once the text landed", async () => {
    await start();
    await ctlRequest(sock, { op: "navigate", entryId: "a1", text: "x", msgId: "n1" });
    expect(await ctlRequest(sock, { op: "status", msgId: "n1" })).toMatchObject({
      msg: { id: "n1", accepted: true },
    });
  });

  it("the command typed by hand with nothing queued is a no-op", async () => {
    await start();
    const cmd = fake.commands.get(NAVIGATE_COMMAND);
    const navigateTree = vi.fn();
    await cmd?.handler("", { ...fake.ctx, navigateTree } as unknown as MuPiCommandContext);
    expect(navigateTree).not.toHaveBeenCalled();
  });
});
