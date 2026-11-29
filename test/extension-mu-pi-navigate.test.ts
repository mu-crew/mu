// The extension's `navigate` op: pi's ctx.navigateTree (in-session branch
// move, no summary) through an internal command, optionally followed by a
// prompt on the new branch. Same command-dispatch pattern as `fresh`.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import muPi, {
  COMMAND_TIMEOUT_MS,
  FRESH_COMMAND,
  type MuPiCommandContext,
  type MuPiContext,
  NAVIGATE_COMMAND,
} from "../extension/mu-pi.js";
import { ctlRequest } from "../src/ctl/client.js";
import { CTL_OPS, INCARNATION_MISMATCH } from "../src/ctl/protocol.js";

type Handler = (event: unknown, ctx: MuPiContext) => unknown;
type Command = { handler: (a: string, c: MuPiCommandContext) => Promise<void> };

type Entry = { id: string; parentId: string | null; type: string; message?: { role: string } };

/** u1 -> a1 -> u2 -> a2, the leaf on a2: a two-turn session. */
function chain(): Entry[] {
  const e = (id: string, parentId: string | null): Entry => ({
    id,
    parentId,
    type: "message",
    message: { role: id.startsWith("u") ? "user" : "assistant" },
  });
  return [e("u1", null), e("a1", "u1"), e("u2", "a1"), e("a2", "u2")];
}

function fakePi(opts: { rejectSend?: boolean; entries?: Entry[]; leaf?: string | null } = {}) {
  const entries = opts.entries ?? chain();
  const byId = new Map(entries.map((e) => [e.id, e]));
  const tree = { leaf: opts.leaf === undefined ? (entries.at(-1)?.id ?? null) : opts.leaf };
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
      getEntry: (id: string) => byId.get(id),
      getEntries: () => entries,
      getLeafId: () => tree.leaf,
    },
    ui: {
      notify: vi.fn(),
      getEditorText: () => editor.text,
      setEditorText: (t: string) => {
        editor.text = t;
      },
    },
  };
  /** pi 1.6.1's AgentSession.navigateTree: a no-op on the raw leaf, else a
   *  user/custom_message target lands on its parent (null: resetLeaf). */
  const before = (e: Entry) =>
    e.type === "custom_message" || (e.type === "message" && e.message?.role === "user");
  const navigateTree = vi.fn(
    async (id: string, _o?: { summarize?: boolean }): Promise<{ cancelled: boolean }> => {
      calls.push(`navigate ${id}`);
      if (id === tree.leaf) return { cancelled: false };
      const e = byId.get(id);
      if (!e) throw new Error(`Entry ${id} not found`);
      tree.leaf = before(e) ? e.parentId : id;
      // pi restores a user message's text into an empty editor.
      if (before(e) && editor.text === "") editor.text = `prompt of ${id}`;
      return { cancelled: false };
    },
  );
  const emit = async (event: string, extra: Record<string, unknown> = {}) => {
    for (const h of handlers.get(event) ?? []) await h({ type: event, ...extra }, ctx);
  };
  const sendUserMessage = vi.fn(async (text: string, _o?: unknown) => {
    if (text === `/${NAVIGATE_COMMAND}` || text === `/${FRESH_COMMAND}`) {
      const cmd = commands.get(text.slice(1));
      if (!cmd) throw new Error("command not registered");
      const ns = (ctx as unknown as { newSession?: () => Promise<{ cancelled: boolean }> })
        .newSession;
      const cctx = {
        ...ctx,
        navigateTree,
        newSession: ns ?? (async () => ({ cancelled: false })),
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
  return { pi, ctx, emit, calls, editor, navigateTree, commands, sendUserMessage, tree };
}

let dir: string;
let sock: string;
let fake: ReturnType<typeof fakePi>;

async function start(opts: Parameters<typeof fakePi>[0] = {}) {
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

  describe("pi 1.6.1 ignores a navigate to its raw leaf", () => {
    it("an unanswered prompt on the leaf: detours to its parent, then lands before it", async () => {
      const entries = chain().slice(0, 3); // u1 a1 u2, leaf u2 (no answer yet)
      await start({ entries });
      const r = await ctlRequest(sock, { op: "navigate", entryId: "u2", text: "retry" });
      expect(r).toMatchObject({ ok: true });
      expect(fake.tree.leaf).toBe("a1");
      expect(fake.calls).toEqual(["navigate a1", "navigate u2", "prompt retry"]);
    });

    it("a parent that is itself a prompt still ends on the target's parent", async () => {
      const entries: Entry[] = [
        ...chain().slice(0, 2),
        { id: "u2", parentId: "a1", type: "message", message: { role: "user" } },
        { id: "c3", parentId: "u2", type: "custom_message" },
      ];
      await start({ entries });
      expect(await ctlRequest(sock, { op: "navigate", entryId: "c3" })).toMatchObject({ ok: true });
      expect(fake.tree.leaf).toBe("u2");
    });

    it("the first prompt on the leaf: detours to another entry, then pi resets the leaf", async () => {
      const entries: Entry[] = [
        { id: "u1", parentId: null, type: "message", message: { role: "user" } },
        { id: "m0", parentId: null, type: "model_change" },
      ];
      await start({ entries, leaf: "u1" });
      expect(await ctlRequest(sock, { op: "navigate", entryId: "u1" })).toMatchObject({ ok: true });
      expect(fake.tree.leaf).toBe(null);
    });

    it("refuses honestly when the leaf prompt is the session's only way back", async () => {
      const entries: Entry[] = [
        { id: "u1", parentId: null, type: "message", message: { role: "user" } },
      ];
      await start({ entries });
      const r = await ctlRequest(sock, { op: "navigate", entryId: "u1", text: "x" });
      expect(r).toMatchObject({ ok: false });
      expect(r.ok ? "" : r.error).toMatch(/cannot move before entry u1/);
      expect(fake.tree.leaf).toBe("u1");
      expect(fake.calls).toEqual([]);
    });

    it("an assistant entry on the leaf is already there: no detour", async () => {
      await start();
      expect(await ctlRequest(sock, { op: "navigate", entryId: "a2" })).toMatchObject({ ok: true });
      expect(fake.calls).toEqual(["navigate a2"]);
    });
  });

  describe("a timed-out navigate never moves or sends late", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setImmediate(r));
      expect(cond()).toBe(true);
    };

    it("a command that runs after the deadline does not move the tree", async () => {
      await start();
      let run: (() => void) | undefined;
      const real = fake.sendUserMessage.getMockImplementation();
      fake.sendUserMessage.mockImplementationOnce(async (text: string, o?: unknown) => {
        // pi dispatches the command late (e.g. behind another command).
        run = () => void real?.(text, o);
      });
      const reply = ctlRequest(sock, { op: "navigate", entryId: "a1", text: "late" });
      await until(() => run !== undefined);
      await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);
      expect(await reply).toMatchObject({ ok: false, error: "navigate timed out" });
      run?.();
      await until(() => true);
      expect(fake.navigateTree).not.toHaveBeenCalled();
      expect(fake.tree.leaf).toBe("a2");
      expect(fake.calls).toEqual([]);
    });

    it("a slow session_before_tree past the deadline: the text is never dispatched", async () => {
      await start();
      let release: (() => void) | undefined;
      const real = fake.navigateTree.getMockImplementation();
      fake.navigateTree.mockImplementationOnce(async (id, o) => {
        await new Promise<void>((r) => {
          release = r;
        });
        return (await real?.(id, o)) ?? { cancelled: false };
      });
      const reply = ctlRequest(sock, { op: "navigate", entryId: "a1", text: "late" });
      await until(() => release !== undefined);
      await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);
      const r = await reply;
      expect(r).toMatchObject({ ok: false });
      expect(r.ok ? "" : r.error).toMatch(/^navigate timed out; pi may still move to entry a1/);
      // While navigateTree is still finishing, both send and a new navigate are refused.
      expect(await ctlRequest(sock, { op: "send", text: "mid" })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/still finishing/),
      });
      release?.();
      await until(() => fake.calls.includes("navigate a1"));
      await until(() => true);
      expect(fake.calls).toEqual(["navigate a1"]); // no "prompt late"
      expect(fake.editor.text).toBe("");
      // After the late move lands, ordinary send is refused until an explicit navigate or successful fresh clears it.
      expect(await ctlRequest(sock, { op: "send", text: "after" })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/branch moved to a1 after a timed-out navigate/),
      });
      // A cancelled fresh must NOT clear staleBranch.
      (fake.ctx as unknown as { newSession?: unknown }).newSession = vi.fn(async () => ({
        cancelled: true,
      }));
      expect(await ctlRequest(sock, { op: "fresh", text: "nope" })).toMatchObject({
        ok: false,
        error: "new session was cancelled",
      });
      expect(await ctlRequest(sock, { op: "send", text: "still blocked" })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/branch moved to a1 after a timed-out navigate/),
      });
      expect(await ctlRequest(sock, { op: "navigate", entryId: "u2" })).toMatchObject({
        ok: true,
      });
      expect(await ctlRequest(sock, { op: "send", text: "now ok" })).toMatchObject({ ok: true });
    });

    it("cancelling the second leg of a raw-leaf detour reports that the branch moved", async () => {
      await start({ entries: chain().slice(0, 3) });
      let n = 0;
      fake.navigateTree.mockImplementation(async () => ({ cancelled: ++n === 2 }));
      const r = await ctlRequest(sock, { op: "navigate", entryId: "u2", text: "retry" });
      expect(r).toMatchObject({ ok: false });
      expect(r.ok ? "" : r.error).toMatch(/^moved to entry a1, then: navigation was cancelled$/);
    });

    it("a stale handler never settles the next navigate", async () => {
      await start();
      let release: (() => void) | undefined;
      const real = fake.navigateTree.getMockImplementation();
      fake.navigateTree.mockImplementationOnce(async () => {
        await new Promise<void>((r) => {
          release = r;
        });
        throw new Error("stale failure");
      });
      const first = ctlRequest(sock, { op: "navigate", entryId: "a1" });
      await until(() => release !== undefined);
      await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);
      await first;
      // While the first navigateTree is still pending, a second navigate is refused.
      expect(await ctlRequest(sock, { op: "navigate", entryId: "u2", text: "go" })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/already in progress/),
      });
      // Once the stale move fails, no branch moved and the next navigate succeeds cleanly.
      release?.();
      await until(() => true);
      fake.navigateTree.mockImplementation(real ?? (async () => ({ cancelled: false })));
      expect(await ctlRequest(sock, { op: "navigate", entryId: "u2", text: "go" })).toMatchObject({
        ok: true,
      });
      expect(fake.calls).toEqual(["navigate u2", "prompt go"]);
    });
  });
});
