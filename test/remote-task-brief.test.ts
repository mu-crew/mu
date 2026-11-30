// spawn --task for a REMOTE hooks worker (spec D17, D11, U21): its brief file
// is written on its host through the profile's exec template, the brief as
// one argument, and a brief over 96 KB is refused with a typed error before
// anything is spawned or sent. The host is a fake node
// (test/_fake-remote-node.ts) whose exec runs each command here; the local
// pane is the fake harness (test/_fake-harness.ts) on the mock tmux's %1.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  briefFileName,
  briefPrintfOperand,
  EXEC_ARG_MAX_BYTES,
  REMOTE_BRIEF_MAX_BYTES,
  remoteBriefScript,
  writeRemoteBriefFile,
} from "../src/agents/hooks-brief.js";
import { getReceipt, requestSha, reserveReceipt } from "../src/agents/receipts.js";
import { onHooksChannel, remoteChannelOf } from "../src/agents/spawn-remote.js";
import {
  getAgent,
  RemoteBriefTooLargeError,
  resetCommandResolverForTests,
  setCommandResolverForTests,
  spawnAutoAttempt,
  spawnForTask,
} from "../src/agents.js";
import { resetRemoteHooksCacheForTests } from "../src/channels/hooks-remote.js";
import { ctlSocketPath } from "../src/ctl/path.js";
import { encode, LineDecoder } from "../src/ctl/protocol.js";
import { type Db, openDb } from "../src/db.js";
import { parseHarnessProbe, recordHostCapabilities } from "../src/host-harnesses.js";
import { addHost, expandHostTemplate, getHost, listHostChannels } from "../src/hosts.js";
import { muxByName } from "../src/mux.js";
import { addTask } from "../src/tasks/edit.js";
import { getTask, taskIdFor } from "../src/tasks.js";
import { resetSleep, setSleepForTests } from "../src/tmux.js";
import { ensureWorkstream } from "../src/workstream.js";
import { INC, withHello } from "./_ctl-ext.js";
import { type FakeHarness, fakeHarness } from "./_fake-harness.js";
import { type FakeRemoteNode, fakeRemoteNode } from "./_fake-remote-node.js";
import { rmFixtureDir } from "./_fs.js";
import { installMux, type MuxHarness, rexSendExecutor } from "./_mux.js";
import { freshMockState, mockTmux } from "./_verbs-mock.js";

let dir: string;
/** The worker's cwd on the "host" (the fake node runs here, so it is a local dir). */
let remoteCwd: string;
let db: Db;
let mux: MuxHarness;
let fake: FakeHarness;
let node: FakeRemoteNode;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mrtb-"));
  // Physical, as the host's `pwd -P` names it (macOS's /var is /private/var).
  remoteCwd = realpathSync(mkdtempSync(join(tmpdir(), "mrtb-cwd-")));
  db = openDb({ path: join(dir, "mu.db") });
  saved = { l: process.env.MU_SPAWN_LIVENESS_MS, a: process.env.MU_SPAWN_ACK_MS };
  process.env.MU_SPAWN_LIVENESS_MS = "0";
  process.env.MU_SPAWN_ACK_MS = "15000";
  setSleepForTests(async () => {});
  setCommandResolverForTests(async (c) => ({ ok: true, binary: c, resolvedPath: `/bin/${c}` }));
  ensureWorkstream(db, "auth");
  addTask(db, { localId: "t1", workstream: "auth", title: "T", impact: 50, effortDays: 1 });
  node = fakeRemoteNode(dir);
  addHost(db, {
    name: "dev",
    shell: "echo {env} -- {cmd}",
    exec: node.exec,
    fetch: "true",
    repo: null,
    max_sessions: null,
  });
  // The local pane is the transport: the harness runs on the node, so a paste fires nothing here.
  fake = fakeHarness(dir, "%1", "sess-1", db);
  fake.acks = false;
  const tmux = mockTmux(freshMockState()).executor;
  mux = installMux("tmux", async (args) => fake.tmux(args) ?? tmux(args));
});

afterEach(() => {
  resetRemoteHooksCacheForTests();
  mux.restore();
  resetSleep();
  resetCommandResolverForTests();
  db.close();
  for (const [k, v] of Object.entries({
    MU_SPAWN_LIVENESS_MS: saved.l,
    MU_SPAWN_ACK_MS: saved.a,
  })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmFixtureDir(dir);
  rmFixtureDir(remoteCwd);
});

const TEXT = "do the thing\nit's 'quoted', \"double\", $HOME and `ticks`\n\n";
const req = (text = TEXT) => ({
  task: "t1",
  text,
  spawn: { name: "worker-1", workstream: "auth", cli: "claude", host: "dev", cwd: remoteCwd },
});
const briefExecs = () => node.execCalls().filter((c) => c.includes("MU_BRIEF"));

describe("the one rule that puts a hook harness on hooks", () => {
  it("tmux anchors and pastes: a hook harness is on hooks; Rex, pi and an unknown cli are not", () => {
    expect(onHooksChannel(muxByName("tmux"), "claude")).toBe(true);
    expect(onHooksChannel(muxByName("rex"), "claude")).toBe(false);
    expect(onHooksChannel(muxByName("tmux"), "pi")).toBe(false);
    expect(onHooksChannel(muxByName("tmux"), undefined)).toBe(false);
  });

  it("remoteChannelOf puts ctl-speaking mixes on ctl ahead of hooks, matching spawn.ts", () => {
    const tmuxMux = muxByName("tmux");
    const rexMux = muxByName("rex");
    expect(remoteChannelOf(tmuxMux, "claude", "pi-meta").channel).toBe("ctl");
    expect(remoteChannelOf(tmuxMux, "pi", "claude --model opus").channel).toBe("ctl");
    expect(remoteChannelOf(tmuxMux, "claude", "claude").channel).toBe("hooks");
    expect(remoteChannelOf(rexMux, "claude", "claude").channel).toBe("mux");
    expect(remoteChannelOf(tmuxMux, "custom", "custom-agent").channel).toBe("mux");
  });
});

/** Nothing of the refused spawn exists: no pane, no worktree or brief file, no row, no claim, no paste. */
function expectNothingCreated(): void {
  expect(getAgent(db, "worker-1", "auth")).toBeUndefined();
  expect(getTask(db, "t1", "auth")).toMatchObject({ ownerId: null, status: "OPEN" });
  const panes = ["new-session", "new-window", "split-window"];
  expect(mux.calls.some((a) => panes.includes(a[0] ?? ""))).toBe(false);
  expect(node.execCalls()).toEqual([]);
  expect(existsSync(join(remoteCwd, ".mu"))).toBe(false);
  expect(fake.submitted).toEqual([]);
  expect(mux.calls.some((a) => a[0] === "paste-buffer")).toBe(false);
}

describe("a remote hooks worker's task spawn writes its brief and syncs turns via mu hook turn (u6)", () => {
  it("an oversized brief is refused up front with RemoteBriefTooLargeError before any effect", async () => {
    const err = await spawnForTask(db, req("x".repeat(97 * 1024))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteBriefTooLargeError);
    expectNothingCreated();
  });

  it("an executor attempt with an oversized brief fails inside the attempt: receipt failed, nothing created", async () => {
    const big = "x".repeat(97 * 1024);
    const taskId = taskIdFor(db, "t1", "auth") ?? 0;
    reserveReceipt(db, {
      taskId,
      attemptKey: "auto:1",
      name: "worker-1",
      workstream: "auth",
      requestSha: requestSha({ name: "worker-1", nextFree: false, text: big, host: "dev" }),
      msgId: "m-1",
    });
    const err = await spawnAutoAttempt(db, {
      ...req(big),
      key: "auto:1",
      guard: () => {},
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteBriefTooLargeError);
    expect(getReceipt(db, taskId, "auto:1")).toMatchObject({ state: "failed" });
    expectNothingCreated();
  });

  it("a manual remote claude task spawn writes the brief file, reads mu hook turn, and confirms via OSC 7501", async () => {
    fake.acks = true;
    fake.emit("session_start", { source: "startup" });
    const out = await spawnForTask(db, req());
    expect(out).toMatchObject({ state: "sent", replay: false });
    expect(out.receipt).toMatchObject({ transport: "hooks" });
    expect(getAgent(db, "worker-1", "auth")).toMatchObject({ host: "dev", channel: "hooks" });
    expect(briefExecs()).toHaveLength(1);
    expect(node.execCalls().some((c) => c.includes("mu hook turn"))).toBe(true);
    expect(fake.submitted.length).toBe(1);
  });

  it("when the remote host's mu hook turn fails, the spawn rolls back unsent with the host error", async () => {
    fake.emit("session_start", { source: "startup" });
    node.failReads(true);
    const err = await spawnForTask(db, req()).catch((e: unknown) => e);
    expect(String((err as Error).message)).toContain("mu hook turn failed");
    expect(getAgent(db, "worker-1", "auth")).toBeUndefined();
  });
});

describe("a remote claude worker and a remote pi worker on one host (spec D17)", () => {
  it("the host's recorded probe passes both: claude on hooks and pi on ctl both run", async () => {
    const caps = parseHarnessProbe(
      [
        "MU_HARNESS claude 1 1 /usr/bin/claude",
        "MU_HARNESS codex 0 0 ",
        "MU_HARNESS cursor-agent 0 0 ",
        "MU_HARNESS muse 0 - ",
        "MU_HARNESS pi - - /usr/bin/pi",
      ].join("\n"),
      "login",
    );
    if (caps === undefined) throw new Error("no caps");
    expect(recordHostCapabilities(db, getHost(db, "dev"), caps)).toBe(true);
    addTask(db, { localId: "t2", workstream: "auth", title: "P", impact: 50, effortDays: 1 });
    // The pi worker's extension, "forwarded" to its derived local socket as its pane starts.
    const server = createServer((c) => {
      const dec = new LineDecoder();
      c.setEncoding("utf8");
      c.on("error", () => {});
      c.on("data", (chunk: string) => {
        for (const line of dec.push(chunk)) {
          const r = JSON.parse(line) as { op: string };
          const idle = { v: 1, ok: true, state: "idle", since: 1, runs: 0, pending: false };
          c.end(encode(withHello(r, idle)));
        }
      });
    });
    const tmux = mockTmux(freshMockState()).executor;
    mux.restore();
    mux = installMux("tmux", async (args) => {
      const res = fake.tmux(args) ?? (await tmux(args));
      if (["new-session", "new-window"].includes(args[0] ?? "") && args.includes("pi-1")) {
        // The session template's forward binds the fresh path the derived socket links to.
        const sock = readlinkSync(ctlSocketPath("auth", "pi-1", dir));
        mkdirSync(dirname(sock), { recursive: true });
        await new Promise<void>((r) => server.listen(sock, () => r()));
      }
      return res;
    });
    try {
      fake.acks = true;
      fake.emit("session_start", { source: "startup" });
      const claude = await spawnForTask(db, req());
      expect(claude).toMatchObject({ state: "sent", replay: false });
      expect(briefExecs()).toHaveLength(1);
      expect(fake.submitted).toHaveLength(1);
      const pi = await spawnForTask(db, {
        task: "t2",
        text: "pi brief",
        spawn: { name: "pi-1", workstream: "auth", cli: "pi", host: "dev", cwd: remoteCwd },
      });
      expect(pi).toMatchObject({ state: "sent", replay: false });
      expect(pi.receipt).toMatchObject({ transport: "ctl", incarnation: INC });
      expect(getAgent(db, "worker-1", "auth")).toMatchObject({ host: "dev", channel: "hooks" });
      expect(getAgent(db, "pi-1", "auth")).toMatchObject({ host: "dev", channel: "ctl" });
      expect(getTask(db, "t1", "auth")?.ownerName).toBe("worker-1");
      expect(getTask(db, "t2", "auth")?.ownerName).toBe("pi-1");
      // The pi brief went through ctl, never a second brief file or paste.
      expect(briefExecs()).toHaveLength(1);
      expect(fake.submitted).toHaveLength(1);
    } finally {
      if (server.listening) await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it.each([
    ["--cli claude --command pi-meta", { cli: "claude", command: "pi-meta" }],
    ["no --cli with --command claude", { command: "claude --model opus" }],
  ])(
    "a ctl-speaking mix (%s) on a remote host spawns on ctl, not refused as remote hooks",
    async (_label, mix) => {
      const server = createServer((c) => {
        const dec = new LineDecoder();
        c.setEncoding("utf8");
        c.on("error", () => {});
        c.on("data", (chunk: string) => {
          for (const line of dec.push(chunk)) {
            const r = JSON.parse(line) as { op: string };
            const idle = { v: 1, ok: true, state: "idle", since: 1, runs: 0, pending: false };
            c.end(encode(withHello(r, idle)));
          }
        });
      });
      const tmux = mockTmux(freshMockState()).executor;
      mux.restore();
      mux = installMux("tmux", async (args) => {
        const res = fake.tmux(args) ?? (await tmux(args));
        if (["new-session", "new-window"].includes(args[0] ?? "") && args.includes("mix-1")) {
          const sock = readlinkSync(ctlSocketPath("auth", "mix-1", dir));
          mkdirSync(dirname(sock), { recursive: true });
          await new Promise<void>((r) => server.listen(sock, () => r()));
        }
        return res;
      });
      try {
        const out = await spawnForTask(db, {
          task: "t1",
          text: "ctl mix brief",
          spawn: { name: "mix-1", workstream: "auth", host: "dev", cwd: remoteCwd, ...mix },
        });
        expect(out).toMatchObject({ state: "sent", replay: false });
        expect(out.receipt).toMatchObject({ transport: "ctl", incarnation: INC });
        expect(getAgent(db, "mix-1", "auth")).toMatchObject({ host: "dev", channel: "ctl" });
        const rk = db.prepare("SELECT remote_key FROM agents WHERE name = 'mix-1'").get() as {
          remote_key: string | null;
        };
        expect(rk.remote_key).toBeNull();
      } finally {
        if (server.listening) await new Promise<void>((r) => server.close(() => r()));
      }
    },
  );

  it("a template-host remote claude task spawn on Rex still spawns as a mux worker", async () => {
    const SID = "session:01a00000-0000-7000-8000-000000000001";
    const WID = "window:01a00000-0000-7000-8000-000000000002";
    const BID = "block:01a00000-0000-7000-8000-000000000003";
    const sent: string[] = [];
    const rexSend = rexSendExecutor(sent);
    mux.restore();
    mux = installMux("rex", async (args) => {
      const cmd = args.join(" ");
      if (cmd.startsWith("api call session.list")) {
        return {
          stdout: JSON.stringify({ sessions: [{ session_id: SID, label: "mu-auth" }] }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (cmd.startsWith("api call session.view")) {
        return {
          stdout: JSON.stringify({ windows: [{ window_id: WID, label: "_mu", blocks: [] }] }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (cmd.startsWith("api call session.new_window")) {
        return {
          stdout: JSON.stringify({ window_id: WID, block_ids: [BID] }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (cmd.startsWith("do client.tab.mute")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return rexSend(args);
    });
    const out = await spawnForTask(db, {
      task: "t1",
      text: "rex remote claude brief",
      spawn: { name: "rex-c1", workstream: "auth", cli: "claude", host: "dev", cwd: remoteCwd },
    });
    expect(out).toMatchObject({ state: "sent", replay: false });
    expect(out.receipt).toMatchObject({ transport: "mux" });
    expect(getAgent(db, "rex-c1", "auth")).toMatchObject({ host: "dev", channel: "mux" });
    const rk = db.prepare("SELECT remote_key FROM agents WHERE name = 'rex-c1'").get() as {
      remote_key: string | null;
    };
    expect(rk.remote_key).toBeNull();
    expect(getTask(db, "t1", "auth")?.ownerName).toBe("rex-c1");
    expect(sent.join("")).toContain("rex remote claude brief");
  });
});

describe("writeRemoteBriefFile", () => {
  it("writes the exact bytes at the cap, and refuses one byte more without running exec", async () => {
    const atCap = `${"a".repeat(REMOTE_BRIEF_MAX_BYTES - 1)}\n`;
    const path = await writeRemoteBriefFile(db, "dev", remoteCwd, "w", "auth", "auto:1", atCap);
    expect(path).toBe(join(remoteCwd, ".mu", briefFileName("w", "auto:1")));
    expect(readFileSync(path, "utf8")).toBe(atCap);
    const calls = node.execCalls().length;
    await expect(
      writeRemoteBriefFile(db, "dev", remoteCwd, "w", "auth", "auto:2", `${atCap}!`),
    ).rejects.toMatchObject({
      name: "RemoteBriefTooLargeError",
      bytes: REMOTE_BRIEF_MAX_BYTES + 1,
      cap: REMOTE_BRIEF_MAX_BYTES,
      host: "dev",
    });
    expect(node.execCalls()).toHaveLength(calls);
    expect(existsSync(join(remoteCwd, ".mu", briefFileName("w", "auto:2")))).toBe(false);
  });

  it("a brief full of apostrophes and backslashes is never grown by quoting: at the cap it is written byte for byte", async () => {
    // Each ' is 5 bytes escaped (\0047), each \ two: the escaped brief is exactly the cap.
    const unit = "it's \\'q\\' ";
    const escapedUnit = Buffer.byteLength(briefPrintfOperand(unit));
    const reps = Math.floor(REMOTE_BRIEF_MAX_BYTES / escapedUnit);
    const pad = "b".repeat(REMOTE_BRIEF_MAX_BYTES - reps * escapedUnit);
    const text = unit.repeat(reps) + pad;
    expect(Buffer.byteLength(briefPrintfOperand(text))).toBe(REMOTE_BRIEF_MAX_BYTES);
    expect(text.split("'").length - 1).toBeGreaterThan(10_000);
    const path = await writeRemoteBriefFile(db, "dev", remoteCwd, "w", "auth", "auto:1", text);
    expect(readFileSync(path, "utf8")).toBe(text);
    // The filled exec template, the one argument the local /bin/sh gets, stays under 128 KiB.
    const cmd = remoteBriefScript(remoteCwd, "w", "auto:1", text);
    const filled = expandHostTemplate(node.exec, { cmd, cwd: remoteCwd }, "exec");
    expect(Buffer.byteLength(filled)).toBeLessThan(EXEC_ARG_MAX_BYTES);
    expect(Buffer.byteLength(filled) - REMOTE_BRIEF_MAX_BYTES).toBeLessThan(4096);
  });

  it("a raw brief under 96 KB that is over it escaped is refused, naming both sizes", async () => {
    const text = "'".repeat(30 * 1024);
    const calls = node.execCalls().length;
    const err = await writeRemoteBriefFile(db, "dev", remoteCwd, "w", "auth", "k", text).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({
      name: "RemoteBriefTooLargeError",
      bytes: 30 * 1024,
      escaped: 5 * 30 * 1024,
      cap: REMOTE_BRIEF_MAX_BYTES,
    });
    expect(String((err as Error).message)).toContain(
      `is ${30 * 1024} bytes (${5 * 30 * 1024} with its \\ and ' escaped)`,
    );
    expect(node.execCalls()).toHaveLength(calls);
  });

  it("a filled template of 128 KiB or more is refused with the typed error, and nothing runs", async () => {
    const longCwd = `/${"c".repeat(40 * 1024)}`;
    const text = "a".repeat(90 * 1024);
    const calls = node.execCalls().length;
    const err = await writeRemoteBriefFile(db, "dev", longCwd, "w", "auth", "k", text).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RemoteBriefTooLargeError);
    expect(err).toMatchObject({ host: "dev", bytes: 90 * 1024, cap: EXEC_ARG_MAX_BYTES });
    expect((err as RemoteBriefTooLargeError).command).toBeGreaterThanOrEqual(EXEC_ARG_MAX_BYTES);
    expect(String((err as Error).message)).toContain("over the 131072-byte limit");
    expect(node.execCalls()).toHaveLength(calls);
    expect(listHostChannels(db, "dev")).toEqual([]);
  });

  it("a host that cannot write it fails with the host named, before any paste", async () => {
    await expect(
      writeRemoteBriefFile(db, "dev", join(remoteCwd, "missing\0"), "w", "auth", "k", "t"),
    ).rejects.toThrow();
    await expect(
      writeRemoteBriefFile(db, "dev", "/proc/no/such/dir", "w", "auth", "k", "t"),
    ).rejects.toMatchObject({ name: "RemotePrepareError", host: "dev" });
  });
});
