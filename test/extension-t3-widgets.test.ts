import { describe, expect, it, vi } from "vitest";
import { DELEGATE_CANCEL_TOOL, type DelegateCtx, registerDelegate } from "../extension/delegate.js";
import {
  createT3SubagentsHub,
  extractTouchedWorkstream,
  extractWorkerSessionFiles,
  isRpcArgv,
  isRpcMode,
  mapTaskStatusToTodoStatus,
  mapWorkerStateToT3State,
  registerT3Todo,
  T3_SUBAGENTS_PREFIX,
  T3_SUBAGENTS_WIDGET_KEY,
  T3_TODO_PREFIX,
  T3_TODO_WIDGET_KEY,
  type T3SubagentsPayload,
  type T3TodoPayload,
} from "../extension/t3-widgets.js";
import { fakeMu, fakePi, flush, installDelegateEnv, ok, tool } from "./_delegate-fixtures.js";

installDelegateEnv();

function parseSubagents(lines: string[] | undefined): T3SubagentsPayload | undefined {
  if (!lines || lines.length === 0) return undefined;
  const line = lines[0] ?? "";
  expect(line.startsWith(T3_SUBAGENTS_PREFIX)).toBe(true);
  return JSON.parse(line.slice(T3_SUBAGENTS_PREFIX.length)) as T3SubagentsPayload;
}

async function fireWithCtx(
  p: ReturnType<typeof fakePi>,
  event: string,
  data: unknown,
  ctx: DelegateCtx,
): Promise<void> {
  for (const h of p.handlers.get(event) ?? []) await h(data, ctx);
}

function parseTodo(lines: string[] | undefined): T3TodoPayload | undefined {
  if (!lines || lines.length === 0) return undefined;
  const line = lines[0] ?? "";
  expect(line.startsWith(T3_TODO_PREFIX)).toBe(true);
  return JSON.parse(line.slice(T3_TODO_PREFIX.length)) as T3TodoPayload;
}

describe("RPC mode detection", () => {
  it("detects --mode rpc and --mode=rpc in argv", () => {
    expect(isRpcArgv(["node", "pi", "--mode", "rpc"])).toBe(true);
    expect(isRpcArgv(["node", "pi", "--mode=rpc"])).toBe(true);
    expect(isRpcArgv(["node", "pi", "--mode", "tui"])).toBe(false);
    expect(isRpcArgv(["node", "pi"])).toBe(false);
  });

  it("trusts ctx.mode when present and falls back to argv when absent", () => {
    expect(isRpcMode({ mode: "rpc" }, ["node", "pi"])).toBe(true);
    expect(isRpcMode({ mode: "tui" }, ["node", "pi", "--mode", "rpc"])).toBe(false);
    expect(isRpcMode({}, ["node", "pi", "--mode", "rpc"])).toBe(true);
    expect(isRpcMode(undefined, ["node", "pi"])).toBe(false);
  });
});

describe("t3-subagents widget in registerDelegate", () => {
  it("emits sessionFile during execute, tracks 2-delegate wave to completion, and clears on shutdown", async () => {
    const mu = fakeMu({
      on: {
        send: async (args) => {
          const name = args[2];
          return ok({ transport: "ctl", runs: 0, sessionFile: `/tmp/${name}.jsonl` });
        },
      },
    });
    const p = fakePi();
    registerDelegate(p.pi, mu.run);
    const widgetCalls: Array<[string, string[] | undefined]> = [];
    const ctx = {
      mode: "rpc",
      hasUI: true,
      ui: {
        notify: vi.fn(),
        setWidget: (key: string, lines: string[] | undefined) => widgetCalls.push([key, lines]),
      },
    };

    await fireWithCtx(p, "agent_start", {}, ctx);
    await tool(p).execute(
      "t1",
      { task: "check auth", label: "auth", wave: "review", model: "anthropic/claude-sonnet-4" },
      undefined,
      undefined,
      ctx,
    );
    expect(widgetCalls).toHaveLength(1);
    expect(widgetCalls[0]?.[0]).toBe(T3_SUBAGENTS_WIDGET_KEY);
    const first = parseSubagents(widgetCalls[0]?.[1]);
    expect(first?.runs).toHaveLength(1);
    expect(first?.runs[0]?.id).toMatch(/^review:[0-9a-f]+-t1-r1$/);
    expect(first?.runs[0]?.state).toBe("running");
    expect(first?.runs[0]?.children).toEqual([
      expect.objectContaining({
        agent: "delegate-auth",
        state: "running",
        model: "anthropic/claude-sonnet-4",
        prompt: "check auth",
        sessionFile: "/tmp/delegate-auth.jsonl",
      }),
    ]);

    await tool(p).execute(
      "t2",
      { task: "check db", label: "db", wave: "review" },
      undefined,
      undefined,
      ctx,
    );
    const bothRunning = parseSubagents(widgetCalls.at(-1)?.[1]);
    expect(bothRunning?.runs).toHaveLength(1);
    expect(bothRunning?.runs[0]?.state).toBe("running");
    expect(bothRunning?.runs[0]?.children).toHaveLength(2);
    expect(bothRunning?.runs[0]?.children[1]).toEqual(
      expect.objectContaining({
        agent: "delegate-db",
        state: "running",
        sessionFile: "/tmp/delegate-db.jsonl",
      }),
    );

    mu.waits
      .get("delegate-auth")
      ?.resolve(ok({ agents: [{ outcome: "done", lastText: "auth looks good" }] }));
    await flush();
    await flush();
    const oneDone = parseSubagents(widgetCalls.at(-1)?.[1]);
    expect(oneDone?.runs[0]?.state).toBe("running");
    expect(oneDone?.runs[0]?.children[0]).toEqual(
      expect.objectContaining({
        agent: "delegate-auth",
        state: "complete",
        sessionFile: "/tmp/delegate-auth.jsonl",
        result: "auth looks good",
      }),
    );
    expect(oneDone?.runs[0]?.children[1]?.state).toBe("running");

    mu.waits
      .get("delegate-db")
      ?.resolve(ok({ agents: [{ outcome: "done", lastText: "db looks good" }] }));
    await flush();
    await flush();
    const allDone = parseSubagents(widgetCalls.at(-1)?.[1]);
    expect(allDone?.runs[0]?.state).toBe("complete");
    expect(allDone?.runs[0]?.children.map((c) => c.state)).toEqual(["complete", "complete"]);

    await p.fire("session_shutdown", {});
    expect(widgetCalls.at(-1)).toEqual([T3_SUBAGENTS_WIDGET_KEY, undefined]);
  });

  it("mints distinct per-turn run IDs across turns (for reused waves and overlapping batches)", async () => {
    const mu = fakeMu();
    const p = fakePi();
    registerDelegate(p.pi, mu.run);
    const widgetCalls: Array<[string, string[] | undefined]> = [];
    const ctx = {
      mode: "rpc",
      hasUI: true,
      ui: {
        notify: vi.fn(),
        setWidget: (key: string, lines: string[] | undefined) => widgetCalls.push([key, lines]),
      },
    };

    // Turn 1 spawns delegate A (still running when turn 2 starts)
    await fireWithCtx(p, "agent_start", {}, ctx);
    await tool(p).execute(
      "t1",
      { task: "a", label: "a", wave: "review" },
      undefined,
      undefined,
      ctx,
    );
    const run1Id = parseSubagents(widgetCalls.at(-1)?.[1])?.runs[0]?.id;

    // Turn 2 spawns delegate B with the same wave name while A is still running
    await fireWithCtx(p, "agent_start", {}, ctx);
    await tool(p).execute(
      "t2",
      { task: "b", label: "b", wave: "review" },
      undefined,
      undefined,
      ctx,
    );
    const runsAfterT2 = parseSubagents(widgetCalls.at(-1)?.[1])?.runs ?? [];
    expect(runsAfterT2).toHaveLength(2);
    expect(runsAfterT2[0]?.id).toBe(run1Id);
    expect(runsAfterT2[1]?.id).not.toBe(run1Id);
    expect(runsAfterT2[1]?.id).toMatch(/^review:[0-9a-f]+-t2-r2$/);
  });

  it("never reuses a settled run ID when another delegate starts in the same turn", async () => {
    const mu = fakeMu();
    const p = fakePi();
    registerDelegate(p.pi, mu.run);
    const widgetCalls: Array<[string, string[] | undefined]> = [];
    const ctx = {
      mode: "rpc",
      hasUI: true,
      ui: {
        notify: vi.fn(),
        setWidget: (key: string, lines: string[] | undefined) => widgetCalls.push([key, lines]),
      },
    };

    await fireWithCtx(p, "agent_start", {}, ctx);
    await tool(p).execute("t1", { task: "a", label: "a" }, undefined, undefined, ctx);
    const run1Id = parseSubagents(widgetCalls.at(-1)?.[1])?.runs[0]?.id;

    // Delegate A finishes within the same turn -> run1 settles
    mu.waits.get("delegate-a")?.resolve(ok({ agents: [{ outcome: "done", lastText: "done a" }] }));
    await flush();
    await flush();
    expect(parseSubagents(widgetCalls.at(-1)?.[1])?.runs[0]?.state).toBe("complete");

    // Delegate B starts in the SAME turn (no new agent_start) -> must get a fresh run ID
    await tool(p).execute("t2", { task: "b", label: "b" }, undefined, undefined, ctx);
    const afterB = parseSubagents(widgetCalls.at(-1)?.[1]);
    expect(afterB?.runs).toHaveLength(1);
    expect(afterB?.runs[0]?.id).not.toBe(run1Id);
    expect(afterB?.runs[0]?.state).toBe("running");
    expect(afterB?.runs[0]?.children.map((c) => c.agent)).toEqual(["delegate-b"]);
  });

  it("uses real T3 states (queued / stopped) and settles an all-stopped run cleanly", async () => {
    process.env.MU_DELEGATE_MAX = "1";
    const mu = fakeMu();
    const p = fakePi();
    registerDelegate(p.pi, mu.run);
    const widgetCalls: Array<[string, string[] | undefined]> = [];
    const ctx = {
      mode: "rpc",
      hasUI: true,
      ui: {
        notify: vi.fn(),
        setWidget: (key: string, lines: string[] | undefined) => widgetCalls.push([key, lines]),
      },
    };

    await fireWithCtx(p, "agent_start", {}, ctx);
    await tool(p).execute("t1", { task: "first", label: "one" }, undefined, undefined, ctx);
    await tool(p).execute("t2", { task: "second", label: "two" }, undefined, undefined, ctx);

    const queuedSnap = parseSubagents(widgetCalls.at(-1)?.[1]);
    expect(queuedSnap?.runs).toHaveLength(1);
    expect(queuedSnap?.runs[0]?.state).toBe("running");
    expect(queuedSnap?.runs[0]?.children.map((c) => [c.agent, c.state])).toEqual([
      ["delegate-one", "running"],
      ["two", "queued"],
    ]);

    const cancelTool = p.tools.get(DELEGATE_CANCEL_TOOL);
    expect(cancelTool).toBeDefined();
    await cancelTool?.execute("c1", { name: "queued-1" }, undefined, undefined, ctx);
    const afterCancelQueued = parseSubagents(widgetCalls.at(-1)?.[1]);
    expect(afterCancelQueued?.runs[0]?.children.map((c) => [c.agent, c.state])).toEqual([
      ["delegate-one", "running"],
      ["two", "stopped"],
    ]);

    // Cancel the running delegate too -> entire run transitions to "stopped"
    await cancelTool?.execute("c2", { name: "delegate-one" }, undefined, undefined, ctx);
    const allStopped = parseSubagents(widgetCalls.at(-1)?.[1]);
    expect(allStopped?.runs[0]?.state).toBe("stopped");
    expect(allStopped?.runs[0]?.children.map((c) => c.state)).toEqual(["stopped", "stopped"]);
  });

  it("preserves t3-subagents and re-adopts under the exact same run ID across /reload", async () => {
    const mu = fakeMu();
    const widgetCalls: Array<[string, string[] | undefined]> = [];
    const ctx: DelegateCtx = {
      mode: "rpc",
      hasUI: true,
      sessionManager: { getSessionId: () => "sess-reload-1" },
      ui: {
        notify: vi.fn(),
        setWidget: (key: string, lines: string[] | undefined) => widgetCalls.push([key, lines]),
      },
    };

    const p1 = fakePi();
    registerDelegate(p1.pi, mu.run);
    await fireWithCtx(p1, "agent_start", {}, ctx);
    await tool(p1).execute("t1", { task: "a", label: "a" }, undefined, undefined, ctx);
    const runIdBeforeReload = parseSubagents(widgetCalls.at(-1)?.[1])?.runs[0]?.id;
    expect(runIdBeforeReload).toBeDefined();

    const countBeforeReload = widgetCalls.length;
    await fireWithCtx(p1, "session_shutdown", { reason: "reload" }, ctx);
    expect(widgetCalls).toHaveLength(countBeforeReload);

    // Reloaded runtime re-adopts the running delegate on session_start
    const p2 = fakePi();
    registerDelegate(p2.pi, mu.run);
    await fireWithCtx(p2, "session_start", { reason: "reload" }, ctx);
    await flush();
    await flush();
    const afterReadopt = parseSubagents(widgetCalls.at(-1)?.[1]);
    expect(afterReadopt?.runs).toHaveLength(1);
    expect(afterReadopt?.runs[0]?.id).toBe(runIdBeforeReload);
    expect(afterReadopt?.runs[0]?.state).toBe("running");
  });

  it("never calls setWidget outside RPC mode", async () => {
    const mu = fakeMu();
    const p = fakePi();
    registerDelegate(p.pi, mu.run);
    const setWidget = vi.fn();
    const tuiCtx = {
      mode: "tui",
      hasUI: true,
      ui: { notify: vi.fn(), setWidget },
    };

    await tool(p).execute("t1", { task: "x", label: "review" }, undefined, undefined, tuiCtx);
    mu.waits.get("delegate-review")?.resolve(ok({ agents: [{ outcome: "done", lastText: "ok" }] }));
    await flush();
    await flush();
    await p.fire("session_shutdown", {});
    expect(setWidget).not.toHaveBeenCalled();
  });

  it("isolates setWidget faults so delegate execution still succeeds", async () => {
    const mu = fakeMu();
    const p = fakePi();
    registerDelegate(p.pi, mu.run);
    const ctx = {
      mode: "rpc",
      hasUI: true,
      ui: {
        notify: vi.fn(),
        setWidget: () => {
          throw new Error("widget boom");
        },
      },
    };

    const res = await tool(p).execute(
      "t1",
      { task: "x", label: "review" },
      undefined,
      undefined,
      ctx,
    );
    expect(res.content[0]?.text).toContain("delegate-review");
  });
});

describe("t3-todo and worker cards (Option A)", () => {
  it("extracts touched non-scratch workstreams and ignores -w on non-mu piped commands", () => {
    expect(extractTouchedWorkstream("bash", { command: "mu task list -w feat-1" })).toBe("feat-1");
    expect(extractTouchedWorkstream("bash", { command: "MU_WORKSTREAM=feat-2 mu task next" })).toBe(
      "feat-2",
    );
    expect(extractTouchedWorkstream("bash", { command: "mu workstream create feat-3" })).toBe(
      "feat-3",
    );
    expect(extractTouchedWorkstream("bash", { command: "mu workstream init feat-3b" })).toBe(
      "feat-3b",
    );
    expect(
      extractTouchedWorkstream("bash", { command: "mu task list -w feat-1 | grep -w TODO" }),
    ).toBe("feat-1");
    expect(
      extractTouchedWorkstream("bash", { command: "mu task list -w scratch" }),
    ).toBeUndefined();
    expect(extractTouchedWorkstream("bash", { command: "ls -la -w feat-1" })).toBeUndefined();
    expect(extractTouchedWorkstream("mu_delegate", { workstream: "feat-4", task: "x" })).toBe(
      "feat-4",
    );
    expect(
      extractTouchedWorkstream("mu_delegate", { record: { task: "feat-5/t1" }, task: "x" }),
    ).toBe("feat-5");
    expect(
      extractTouchedWorkstream("mu_delegate", { workstream: "scratch", task: "x" }),
    ).toBeUndefined();
  });

  it("maps mu task statuses and real RuntimeState worker states cleanly", () => {
    expect(mapTaskStatusToTodoStatus("OPEN")).toBe("pending");
    expect(mapTaskStatusToTodoStatus("IN_PROGRESS")).toBe("running");
    expect(mapTaskStatusToTodoStatus("CLOSED")).toBe("completed");
    expect(mapWorkerStateToT3State("busy")).toBe("running");
    expect(mapWorkerStateToT3State("needs_permission")).toBe("paused");
    expect(mapWorkerStateToT3State("needs_input")).toBe("complete");
    expect(mapWorkerStateToT3State("unknown")).toBe("complete");
  });

  it("extracts worker sessionFile from spawn, agent wait, and mu wait (even with trailing muzzle line)", () => {
    const spawnOut = `${JSON.stringify({
      ok: true,
      data: {
        agent: { name: "w1", workstream: "feat" },
        send: { ok: true, sessionFile: "/tmp/w1.jsonl" },
      },
    })}\nmuzzle: waited 0s for 1 slots, ran 1s`;
    expect(
      extractWorkerSessionFiles({ content: [{ type: "text", text: spawnOut }] }, "feat"),
    ).toEqual([{ key: "feat/w1", sessionFile: "/tmp/w1.jsonl" }]);

    const waitOut = JSON.stringify({
      ok: true,
      data: {
        snapshots: [{ ref: "agent:feat/w2", owner: "w2", sessionFile: "/tmp/w2.jsonl" }],
      },
    });
    expect(extractWorkerSessionFiles({ content: [{ type: "text", text: waitOut }] })).toEqual([
      { key: "feat/w2", sessionFile: "/tmp/w2.jsonl" },
    ]);
  });

  it("activates on touched workstream, projects tasks to t3-todo, polls busy workers to settle after agent_end, and mints fresh run IDs on next busy cycle", async () => {
    const p = fakePi();
    const hub = createT3SubagentsHub(["node", "pi"]);
    const widgetCalls: Array<[string, string[] | undefined]> = [];
    const ctx = {
      mode: "rpc",
      hasUI: true,
      ui: {
        notify: vi.fn(),
        setWidget: (key: string, lines: string[] | undefined) => widgetCalls.push([key, lines]),
      },
    };

    let workerState = "busy";
    const run = vi.fn(async (args: readonly string[]) => {
      if (args[0] === "task" && args[1] === "list") {
        return ok({
          items: [
            { id: "t1", title: "Design API", status: "CLOSED", kind: "work" },
            { id: "t2", title: "Implement", status: "IN_PROGRESS", kind: "work" },
            { id: "t3", title: "Write tests", status: "OPEN", kind: "work" },
            { id: "d1", title: "Internal delegate", status: "OPEN", kind: "delegate" },
          ],
        });
      }
      if (args[0] === "agent" && args[1] === "list") {
        return ok({
          agents: [
            {
              name: "w1",
              workstream: "feat",
              state: workerState,
              command: "pi --model anthropic/claude-sonnet-4",
            },
            { name: "orchestrator", workstream: "feat", state: "busy" },
          ],
        });
      }
      return ok({});
    });

    registerT3Todo(p.pi, run, { MU_AGENT_NAME: "orchestrator" }, ["node", "pi"], hub, {
      pollMs: 15,
    });

    await fireWithCtx(p, "session_start", {}, ctx);
    await fireWithCtx(p, "agent_start", {}, ctx);
    await flush();
    // Option A: nothing emitted before a non-scratch workstream is touched
    expect(run).not.toHaveBeenCalled();
    expect(widgetCalls).toHaveLength(0);

    // Agent runs `mu agent spawn w1 -w feat --json`
    const spawnJson = JSON.stringify({
      ok: true,
      data: {
        agent: { name: "w1", workstream: "feat" },
        send: { ok: true, sessionFile: "/tmp/worker-w1.jsonl" },
      },
    });
    await fireWithCtx(
      p,
      "tool_execution_start",
      { toolCallId: "b1", toolName: "bash", args: { command: "mu agent spawn w1 -w feat --json" } },
      ctx,
    );
    await fireWithCtx(
      p,
      "tool_execution_end",
      {
        toolCallId: "b1",
        toolName: "bash",
        result: { content: [{ type: "text", text: spawnJson }] },
      },
      ctx,
    );
    await flush();
    await flush();

    const todoCall = widgetCalls.find(([k]) => k === T3_TODO_WIDGET_KEY);
    expect(todoCall).toBeDefined();
    expect(parseTodo(todoCall?.[1])).toEqual({
      id: "mu:feat",
      explanation: "mu:feat",
      steps: [
        { id: "t1", text: "t1: Design API", status: "completed" },
        { id: "t2", text: "t2: Implement", status: "running" },
        { id: "t3", text: "t3: Write tests", status: "pending" },
      ],
    });

    const firstSubagent = parseSubagents(
      widgetCalls.find(([k]) => k === T3_SUBAGENTS_WIDGET_KEY)?.[1],
    );
    const firstWorkerRunId = firstSubagent?.runs[0]?.id;
    expect(firstWorkerRunId).toMatch(/^mu-workers:feat:[0-9a-f]+-1$/);
    expect(firstSubagent?.runs[0]).toEqual({
      id: firstWorkerRunId,
      state: "running",
      children: [
        {
          id: "worker:feat/w1",
          agent: "w1",
          state: "running",
          model: "anthropic/claude-sonnet-4",
          sessionFile: "/tmp/worker-w1.jsonl",
          progress: "busy",
        },
      ],
    });

    // Parent turn ends while worker is still busy; worker finishes between turns -> poll settles it!
    await fireWithCtx(p, "agent_end", {}, ctx);
    workerState = "needs_input";
    await new Promise((r) => setTimeout(r, 45));

    const afterPoll = parseSubagents(
      widgetCalls.filter(([k]) => k === T3_SUBAGENTS_WIDGET_KEY).at(-1)?.[1],
    );
    expect(afterPoll?.runs[0]).toEqual({
      id: firstWorkerRunId,
      state: "complete",
      children: [
        {
          id: "worker:feat/w1",
          agent: "w1",
          state: "complete",
          model: "anthropic/claude-sonnet-4",
          sessionFile: "/tmp/worker-w1.jsonl",
          progress: "needs_input",
        },
      ],
    });

    // Next turn: worker becomes busy again -> mints a NEW run id (never reuses settled id!)
    workerState = "busy";
    await fireWithCtx(p, "agent_start", {}, ctx);
    await flush();
    await flush();
    const secondRun = parseSubagents(
      widgetCalls.filter(([k]) => k === T3_SUBAGENTS_WIDGET_KEY).at(-1)?.[1],
    );
    expect(secondRun?.runs[0]?.id).not.toBe(firstWorkerRunId);
    expect(secondRun?.runs[0]?.id).toMatch(/^mu-workers:feat:[0-9a-f]+-2$/);
    expect(secondRun?.runs[0]?.state).toBe("running");

    await fireWithCtx(p, "session_shutdown", {}, ctx);
    expect(widgetCalls.filter(([k]) => k === T3_TODO_WIDGET_KEY).at(-1)).toEqual([
      T3_TODO_WIDGET_KEY,
      undefined,
    ]);
  });

  it("does nothing in TUI mode or inside managed worker/delegate children", async () => {
    const p1 = fakePi();
    const hub1 = createT3SubagentsHub(["node", "pi"]);
    const setWidget1 = vi.fn();
    const tuiCtx = { mode: "tui", hasUI: true, ui: { notify: vi.fn(), setWidget: setWidget1 } };
    const run1 = vi.fn(async () => ok({ items: [], agents: [] }));

    registerT3Todo(p1.pi, run1, { MU_WORKSTREAM: "feat" }, ["node", "pi"], hub1);
    await fireWithCtx(p1, "session_start", {}, tuiCtx);
    await fireWithCtx(p1, "agent_start", {}, tuiCtx);
    await flush();
    expect(run1).not.toHaveBeenCalled();
    expect(setWidget1).not.toHaveBeenCalled();

    // Managed child (e.g. mux-free delegate running `pi --mode rpc` with MU_MANAGED_AGENT=1)
    const p2 = fakePi();
    const hub2 = createT3SubagentsHub(["node", "pi", "--mode", "rpc"]);
    const setWidget2 = vi.fn();
    const rpcCtx = { mode: "rpc", hasUI: true, ui: { notify: vi.fn(), setWidget: setWidget2 } };
    const run2 = vi.fn(async () => ok({ items: [], agents: [] }));

    registerT3Todo(
      p2.pi,
      run2,
      { MU_WORKSTREAM: "feat", MU_MANAGED_AGENT: "1" },
      ["node", "pi", "--mode", "rpc"],
      hub2,
    );
    await fireWithCtx(p2, "session_start", {}, rpcCtx);
    await fireWithCtx(p2, "agent_start", {}, rpcCtx);
    await flush();
    expect(run2).not.toHaveBeenCalled();
    expect(setWidget2).not.toHaveBeenCalled();
  });
});
