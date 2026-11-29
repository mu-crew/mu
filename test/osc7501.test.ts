// OSC 7501: tmux/vtmux pane status, @mu_* spawn tags, state precedence,
// doctor row, and the delegates "waiting" sub-record.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claimDelegatesStatus,
  claimPaneRole,
  clearPaneRole,
  delegatesOsc,
  emitDelegatesStatus,
  paneRole,
  resetDelegatesStatusForTests,
  resetPaneRoleForTests,
  roleOsc,
  setTtyWriterForTests,
} from "../extension/delegate-osc.js";
import { resetAgentStateCacheForTests } from "../src/agent-state.js";
import {
  readHooksPane,
  sendGate,
  setMurmurPaneRunnerForTests,
} from "../src/channels/hooks-pane.js";
import { readAgentStates } from "../src/channels/index.js";
import { type Db, openDb } from "../src/db.js";
import { murmurDoctorCheck } from "../src/doctor-summary.js";
import { setMuxForTests, tmuxBackend } from "../src/mux.js";
import {
  paneProgram,
  paneStatus,
  resetTmuxExecutor,
  setSleepForTests,
  setTmuxExecutor,
  spawnAgent,
  type TmuxExecResult,
} from "../src/tmux.js";
import { withServerIdentity } from "./_verbs-mock.js";

const ok = (stdout = ""): TmuxExecResult => ({ stdout, stderr: "", exitCode: 0 });
const status = (fields: string) => {
  setTmuxExecutor(async () => ok(`${fields}\n`));
  return paneStatus("%3");
};
// version|enabled|state|kind|id|root_state|time
const row = (o: { v?: string; on?: string; s?: string; k?: string; id?: string; r?: string }) =>
  `${o.v ?? "vtmux 1"}|${o.on ?? "on"}|${o.s ?? ""}|${o.k ?? ""}|${o.id ?? ""}|${o.r ?? ""}|1700`;

beforeEach(() => {
  setSleepForTests(async () => {});
  resetAgentStateCacheForTests();
});
afterEach(() => {
  resetTmuxExecutor();
  setMuxForTests(undefined);
  setTtyWriterForTests(() => {});
});

describe("tmux paneStatus (vtmux OSC 7501)", () => {
  it("asks for every field in one display-message", async () => {
    const calls: string[][] = [];
    setTmuxExecutor(async (args) => {
      calls.push([...args]);
      return ok(`${row({})}\n`);
    });
    await paneStatus("%3");
    expect(calls).toHaveLength(1);
    const fmt = calls[0]?.at(-1) ?? "";
    expect(calls[0]?.[0]).toBe("display-message");
    for (const f of [
      "vtmux_version",
      "vtmux-program-status",
      "pane_program_state",
      "pane_program_kind",
      "pane_program_id",
      "pane_program_root_state",
      "pane_program_state_time",
      "pane_program_message",
    ]) {
      expect(fmt).toContain(`#{${f}}`);
    }
  });

  it("maps root states like Rex", async () => {
    expect(await status(row({ s: "blocked", k: "permission" }))).toBe("needs_permission");
    expect(await status(row({ s: "blocked", k: "question" }))).toBe("needs_input");
    expect(await status(row({ s: "working", r: "working" }))).toBe("busy");
    for (const s of ["idle", "done", "error"]) {
      expect(await status(row({ s }))).toBe("needs_input");
    }
    expect(await status(row({}))).toBeUndefined();
  });

  it("ignores a child sub-tool record: the root state speaks, its kind is not used", async () => {
    expect(await status(row({ s: "blocked", k: "question", id: "cargo", r: "idle" }))).toBe(
      "needs_input",
    );
    expect(await status(row({ s: "working", id: "cargo", r: "idle" }))).toBe("needs_input");
    expect(await status(row({ s: "working", id: "cargo", r: "working" }))).toBe("busy");
    expect(await status(row({ s: "working", id: "cargo", r: "" }))).toBeUndefined();
  });

  it("a permission sub-record outranks a working root, but not mu's delegates record", async () => {
    expect(await status(row({ s: "blocked", k: "permission", id: "claude", r: "working" }))).toBe(
      "needs_permission",
    );
    expect(
      await status(row({ s: "blocked", k: "permission", id: "mu/delegates", r: "working" })),
    ).toBe("busy");
    // A non-permission child still leaves the root to speak.
    expect(await status(row({ s: "blocked", k: "question", id: "cargo", r: "working" }))).toBe(
      "busy",
    );
  });

  it("is undefined on plain tmux or with vtmux-program-status off", async () => {
    expect(await status(row({ v: "", s: "working" }))).toBeUndefined();
    expect(await status(row({ on: "off", s: "working" }))).toBeUndefined();
    expect(await status(row({ on: "", s: "working" }))).toBeUndefined();
  });

  it("is undefined when the pane is gone", async () => {
    setTmuxExecutor(async () => ({ stdout: "", stderr: "can't find pane: %3", exitCode: 1 }));
    expect(await paneStatus("%3")).toBeUndefined();
  });
});

describe("tmux paneProgram", () => {
  const program = async (fields: string) => {
    setTmuxExecutor(async () => ok(`${fields}\n`));
    return paneProgram("%3");
  };

  it.each(["idle", "working", "blocked", "done", "error"])(
    "preserves %s and report metadata",
    async (s) => {
      // vtmux decodes the OSC base64 UTF-8 msg before exposing the format variable.
      expect(await program(`${row({ s, k: "question" })}|héllo | 世界 `)).toEqual({
        state: s,
        kind: s === "blocked" ? "question" : null,
        msg: "héllo | 世界 ",
        sinceMs: 1700000,
      });
    },
  );

  it.each([
    ["0", null],
    ["1795955174", 1795955174000],
    ["1795955174000", 1795955174000],
    ["9007199254740992", null],
  ])("normalizes vtmux timestamp %s", async (time, sinceMs) => {
    expect(await program(`vtmux|on|done||||${time}|`)).toMatchObject({ sinceMs });
  });

  it("preserves the root permission record and its full message", async () => {
    const msg = "é".repeat(125);
    expect(await program(`${row({ s: "blocked", k: "permission", id: "" })}|${msg}`)).toEqual({
      state: "blocked",
      kind: "permission",
      msg,
      sinceMs: 1700000,
    });
  });

  it("keeps permission precedence and never borrows a sub-tool's metadata", async () => {
    expect(
      await program(`${row({ s: "blocked", k: "permission", id: "claude", r: "working" })}|Allow?`),
    ).toEqual({ state: "blocked", kind: "permission", msg: "Allow?", sinceMs: 1700000 });
    for (const id of ["cargo", "mu/delegates"]) {
      expect(
        await program(
          `${row({ s: "blocked", k: id === "cargo" ? "question" : "permission", id, r: "working" })}|child`,
        ),
      ).toEqual({ state: "working", kind: null, msg: null, sinceMs: null });
    }
  });

  it("reads the word `none` vtmux prints for a kind-less record as no kind", async () => {
    expect(await program(`${row({ s: "blocked", k: "none", id: "" })}|why`)).toEqual({
      state: "blocked",
      kind: null,
      msg: "why",
      sinceMs: 1700000,
    });
    // ...so it is not a permission dialog.
    expect(await status(row({ s: "blocked", k: "none", id: "" }))).toBe("needs_input");
  });

  it("returns undefined without a native record and null for missing metadata", async () => {
    expect(await program(row({}))).toBeUndefined();
    expect(await program(row({ s: "idle", v: "" }))).toBeUndefined();
    expect(await program("vtmux|on|done|||||")).toEqual({
      state: "done",
      kind: null,
      msg: null,
      sinceMs: null,
    });
  });
});

describe("spawn tagging", () => {
  it("sets @mu_* options on the new pane, once it exists", async () => {
    const calls: string[][] = [];
    setTmuxExecutor(
      withServerIdentity(async (args) => {
        calls.push([...args]);
        if (args[0] === "has-session") return { stdout: "", stderr: "no", exitCode: 1 };
        return args[0] === "new-session" ? ok("%7\n") : ok();
      }),
    );
    await spawnAgent({
      session: "mu-x",
      window: "w1",
      name: "w1",
      cli: "pi",
      command: "pi",
      env: { MU_AGENT_NAME: "w1" },
      paneOptions: { "@mu_agent": "w1", "@mu_workstream": "ws", "@mu_role": "worker" },
    });
    const set = calls.filter((a) => a.includes("set-option") || a.join(" ").includes("set-option"));
    const flat = set.map((a) => a.join(" "));
    for (const [k, v] of [
      ["@mu_agent", "w1"],
      ["@mu_workstream", "ws"],
      ["@mu_role", "worker"],
    ]) {
      expect(flat.some((l) => l.includes(k as string) && l.includes(v as string))).toBe(true);
    }
    // env still carried
    expect(calls.find((a) => a[0] === "new-session")).toContain("MU_AGENT_NAME=w1");
  });

  it("a failing tag does not cost the pane", async () => {
    setTmuxExecutor(
      withServerIdentity(async (args) => {
        if (args[0] === "has-session") return { stdout: "", stderr: "no", exitCode: 1 };
        if (args.join(" ").includes("set-option"))
          return { stdout: "", stderr: "boom", exitCode: 1 };
        return args[0] === "new-session" ? ok("%7\n") : ok();
      }),
    );
    const id = await spawnAgent({
      session: "mu-x",
      window: "w1",
      name: "w1",
      cli: "pi",
      command: "pi",
      env: {},
      paneOptions: { "@mu_agent": "w1" },
    });
    expect(id).toBe("%7");
  });
});

describe("spawn tag atomicity", () => {
  it("sets the three tags in one ;-chained tmux invocation", async () => {
    const calls: string[][] = [];
    setTmuxExecutor(
      withServerIdentity(async (args) => {
        calls.push([...args]);
        if (args[0] === "has-session") return { stdout: "", stderr: "no", exitCode: 1 };
        return args[0] === "new-session" ? ok("%7\n") : ok();
      }),
    );
    await spawnAgent({
      session: "mu-x",
      window: "w1",
      name: "w1",
      cli: "pi",
      command: "pi",
      env: {},
      paneOptions: { "@mu_agent": "w1", "@mu_workstream": "ws", "@mu_role": "worker" },
    });
    const sets = calls.filter((a) => a.includes("set-option"));
    expect(sets).toHaveLength(1);
    expect(sets[0]?.filter((a) => a === ";")).toHaveLength(2);
    expect(sets[0]?.filter((a) => a === "set-option")).toHaveLength(3);
  });
});

describe("batched state read on tmux", () => {
  const agents = [
    { name: "a", workstreamName: "ws", paneId: "%3" },
    { name: "b", workstreamName: "ws", paneId: "%4" },
  ];

  it("stock tmux pays no display-message per pane", async () => {
    setMuxForTests(tmuxBackend);
    const calls: string[] = [];
    setTmuxExecutor(
      withServerIdentity(async (args) => {
        calls.push(args[0] ?? "");
        if (args[0] === "list-panes") return ok("%3|working|1700||\n%4|idle|1700||\n");
        return ok();
      }),
    );
    const r = await readAgentStates(agents);
    expect(calls).not.toContain("display-message");
    expect(r.get("ws/a")).toMatchObject({ state: "busy" });
  });

  it("vtmux with status off pays none either; on, it reads each pane", async () => {
    setMuxForTests(tmuxBackend);
    let probes = 0;
    const run = (on: string) =>
      setTmuxExecutor(
        withServerIdentity(async (args) => {
          if (args[0] === "list-panes") {
            return ok(`%3|working|1700|vtmux 1|${on}\n%4|working|1700|vtmux 1|${on}\n`);
          }
          if (args[0] === "display-message") {
            probes++;
            return ok(`${row({ s: "idle" })}\n`);
          }
          return ok();
        }),
      );
    run("off");
    await readAgentStates(agents);
    expect(probes).toBe(0);
    resetAgentStateCacheForTests();
    run("on");
    await readAgentStates(agents);
    expect(probes).toBe(2);
  });
});

describe("hooks channel on vtmux without murmur", () => {
  let dir: string;
  let db: Db;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mu-osc-hooks-"));
    db = openDb({ path: join(dir, "mu.db") });
  });
  afterEach(() => {
    setMurmurPaneRunnerForTests(null);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = async (fields: string) => {
    setMuxForTests(tmuxBackend);
    setMurmurPaneRunnerForTests(async () => null);
    // A record changed just now: a stale one reads unknown, not working.
    const fresh = fields.replace(/\|1700$/, `|${Math.floor(Date.now() / 1000)}`);
    setTmuxExecutor(async () => ok(`${fresh}\n`));
    return readHooksPane("%3", null, db);
  };

  it("reads the native state, so the send gate decides", async () => {
    const idle = await read(row({ s: "idle" }));
    expect(sendGate(idle, Date.now(), 600_000)).toEqual({ ok: true });
    const busy = await read(row({ s: "working", r: "working" }));
    expect(sendGate(busy, Date.now(), 600_000)).toMatchObject({ ok: false, state: "running" });
    const perm = await read(row({ s: "blocked", k: "permission" }));
    expect(sendGate(perm, Date.now(), 600_000)).toMatchObject({ ok: false, state: "blocked" });
  });

  it("stays unanswered on stock tmux", async () => {
    expect(await read(row({ v: "", s: "idle" }))).toBeUndefined();
  });
});

describe("state precedence on tmux", () => {
  const agent = { name: "w1", workstreamName: "ws", paneId: "%3" };

  it("vtmux's report beats murmur (no murmur hooks needed)", async () => {
    setMuxForTests(tmuxBackend);
    setTmuxExecutor(
      withServerIdentity(async (args) => {
        if (args[0] === "list-panes") return ok("%3|||vtmux 1|on\n");
        if (args[0] === "display-message") return ok(`${row({ s: "working", r: "working" })}\n`);
        return ok();
      }),
    );
    const r = (await readAgentStates([agent])).get("ws/w1");
    expect(r).toMatchObject({ state: "busy", source: "tmux", alive: true });
  });
});

describe("doctor row on vtmux", () => {
  it("is ok when vtmux-program-status is on, without murmur", () => {
    const c = murmurDoctorCheck("vtmux", { vtmuxProgramStatus: true });
    expect(c.status).toBe("ok");
    expect(c.detail).toContain("vtmux");
  });
  it("warns when vtmux-program-status is off", () => {
    const c = murmurDoctorCheck("vtmux", { vtmuxProgramStatus: false });
    expect(c.status).toBe("warn");
    expect(c.detail).toContain("vtmux-program-status");
  });
});

describe("delegates waiting record", () => {
  it("encodes working with a base64 message, and clear at zero", () => {
    const b64 = Buffer.from("waiting on 2 delegates").toString("base64");
    expect(delegatesOsc(2)).toBe(`\x1b]7501;state=working:id=mu/delegates:msg=${b64}\x1b\\`);
    expect(delegatesOsc(0)).toBe("\x1b]7501;state=clear:id=mu/delegates\x1b\\");
  });

  afterEach(() => resetDelegatesStatusForTests());

  it("goes to the tty writer, never stdout", () => {
    const seen: string[] = [];
    setTtyWriterForTests((d) => seen.push(d));
    claimDelegatesStatus(true);
    emitDelegatesStatus(1);
    expect(seen).toEqual([delegatesOsc(0), delegatesOsc(1)]);
  });

  it("a pi that does not own its pane (nested, headless) never writes it", () => {
    const seen: string[] = [];
    setTtyWriterForTests((d) => seen.push(d));
    claimDelegatesStatus(false);
    emitDelegatesStatus(1);
    emitDelegatesStatus(0);
    expect(seen).toEqual([]);
  });

  it("held until the pane is claimed; the owner's claim clears a stale record at 0", () => {
    const seen: string[] = [];
    setTtyWriterForTests((d) => seen.push(d));
    emitDelegatesStatus(2);
    expect(seen).toEqual([]);
    claimDelegatesStatus(true);
    expect(seen).toEqual([delegatesOsc(2)]);
    resetDelegatesStatusForTests();
    seen.splice(0);
    claimDelegatesStatus(true);
    expect(seen).toEqual([delegatesOsc(0)]);
  });
});

describe("mu/role sub-record (Rex only)", () => {
  const rex = { TERM_PROGRAM: "rex", REX_SESSION: "s1", MU_MANAGED_AGENT: "1", MU_AGENT_NAME: "w" };
  afterEach(() => resetPaneRoleForTests());

  it("reports idle under mu/role with the role as base64 title; clear removes it", () => {
    expect(roleOsc("orchestrator")).toBe(
      `\x1b]7501;state=idle:id=mu/role:title=${Buffer.from("orchestrator").toString("base64")}\x1b\\`,
    );
    expect(roleOsc(undefined)).toBe("\x1b]7501;state=clear:id=mu/role\x1b\\");
  });

  it("reads the role only in a Rex terminal, for a mu-placed agent", () => {
    expect(paneRole(rex)).toBe("worker");
    expect(paneRole({ ...rex, MU_ORCHESTRATOR: "1" })).toBe("orchestrator");
    expect(paneRole({ ...rex, MU_ORCHESTRATOR: "" })).toBe("worker");
    // As resolveActorRole: MU_DELEGATE wins over MU_ORCHESTRATOR.
    expect(paneRole({ ...rex, MU_DELEGATE: "1" })).toBe("delegate");
    expect(paneRole({ ...rex, MU_DELEGATE: "1", MU_ORCHESTRATOR: "1" })).toBe("delegate");
    // Current Rex sets $REX_BLOCK without $REX_SESSION.
    expect(paneRole({ ...rex, REX_SESSION: "", REX_BLOCK: "block:1" })).toBe("worker");
    // tmux carries @mu_role; tmux inside Rex sets its own TERM_PROGRAM.
    expect(paneRole({ ...rex, TERM_PROGRAM: "tmux" })).toBeUndefined();
    expect(paneRole({ ...rex, REX_SESSION: "" })).toBeUndefined();
    expect(paneRole({ ...rex, MU_MANAGED_AGENT: "" })).toBeUndefined();
    expect(paneRole({ ...rex, MU_AGENT_NAME: "" })).toBeUndefined();
  });

  it("only the owner writes it, and shutdown clears only what this process wrote", () => {
    const seen: string[] = [];
    setTtyWriterForTests((d) => seen.push(d));
    claimPaneRole(false, rex);
    clearPaneRole();
    claimPaneRole(true, { ...rex, TERM_PROGRAM: "tmux" });
    clearPaneRole();
    expect(seen).toEqual([]);
    claimPaneRole(true, rex);
    clearPaneRole();
    clearPaneRole();
    expect(seen).toEqual([roleOsc("worker"), roleOsc(undefined)]);
  });
});
