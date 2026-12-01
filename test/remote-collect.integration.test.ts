// `agent collect` and the remote half of `agent close` against REAL git
// (v_remote_collect), with no real host: the "remote" is a repo in a temp dir,
// the profile's `exec` is `sh -c`, and `fetch` is a local `git fetch` of the
// remote worktree's path into a local clone. The mux is the fake tmux (a pane
// is just a row in a map), so the lease and kill order are the real code.
// Pins what the fast tier cannot: the pinned ref is a real ref, a no-op or
// stale fetch is refused, FETCH_HEAD is never shared, the removal is a real
// `git worktree remove` that refuses real dirt and a real moved HEAD.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentReplacedError } from "../src/agents/errors.js";
import { closeAgent, getAgent, insertAgent } from "../src/agents.js";
import { classifyError } from "../src/cli/handle.js";
import { type Db, openDb } from "../src/db.js";
import {
  addHost,
  admitHostChannel,
  bindHostChannel,
  HostHandbackError,
  listHostChannels,
} from "../src/hosts.js";
import {
  asideOf,
  closeRemoteWorktree,
  RemoteCloseRefusedError,
  removeRemoteWorktree,
  setRemoteSettleForTests,
} from "../src/remote-agent.js";
import { collectRef, collectRemoteAgent, RemoteCollectError } from "../src/remote-collect.js";
import { claimTask } from "../src/tasks/claim.js";
import { addTask } from "../src/tasks/edit.js";
import { getTask } from "../src/tasks.js";
import { ensureWorkstream } from "../src/workstream.js";
import { fakeRemoteNode } from "./_fake-remote-node.js";
import { rmFixtureDir } from "./_fs.js";
import { commitFileIn, copyGitFixture, gitIn, gitSupportsReftable } from "./_git.js";
import { installMux, type MuxHarness } from "./_mux.js";
import { runCliJson } from "./_runCli.js";
import { FAKE_SERVER_IDENTITY, freshMockState, type MockState, mockTmux } from "./_verbs-mock.js";

let dir: string;
let remote: string;
let local: string;
let db: Db;
let mux: MuxHarness;
let state: MockState;
let base: string;

const wtPath = (name: string): string => join(dir, "wts", name);
const ref = (name: string): string => collectRef("auth", name);
const localRef = (name: string): string | undefined => {
  try {
    return gitIn(local, "rev-parse", "--verify", "-q", ref(name));
  } catch {
    return undefined;
  }
};
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A remote worktree at `wtPath(name)` (as `spawn --worktree` makes it) and its agent row, with or without a live pane holding the channel. */
async function remoteAgent(name: string, o: { host?: string; pane?: boolean } = {}) {
  const host = o.host ?? "wide";
  gitIn(remote, "worktree", "add", "--detach", wtPath(name), base);
  const pane = `%${state.nextPaneId++}`;
  if (o.pane !== false) state.panes.set(pane, { windowId: "@1", paneId: pane, command: "ssh" });
  const row = insertAgent(db, {
    name,
    workstream: "auth",
    paneId: pane,
    // The server spawn recorded (the fake tmux's): close kills only a pane it can verify.
    paneIdentity: FAKE_SERVER_IDENTITY,
    cwd: wtPath(name),
    base,
    host,
    repo: remote,
  });
  if (o.pane !== false) {
    const { lease } = await admitHostChannel(db, host, `spawn:auth/${name}`);
    bindHostChannel(db, lease, { agentId: row.incarnation, paneId: pane });
  }
  return row;
}
const collect = (name: string) => collectRemoteAgent(db, { workstream: "auth", name, repo: local });
const close = (name: string, over: { keepBranch?: boolean; discard?: boolean } = {}) =>
  closeAgent(db, name, { workstream: "auth", ...over });
const commitIn = (name: string, file: string): string => commitFileIn(wtPath(name), file, file);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "mrci-")));
  remote = join(dir, "remote");
  local = join(dir, "local");
  mkdirSync(remote);
  copyGitFixture(remote);
  base = gitIn(remote, "rev-parse", "HEAD");
  gitIn(dir, "clone", "-q", remote, local);
  mkdirSync(join(dir, "wts"));
  db = openDb({ path: join(dir, "mu.db") });
  ensureWorkstream(db, "auth");
  const exec = join(dir, "exec.sh");
  // `hook` (if present) runs once, right before a `worktree remove`: a HEAD moving between the check and the removal.
  writeFileSync(
    exec,
    `#!/bin/sh
case "$1" in *'worktree remove'*) [ -f '${dir}/hook' ] && { sh '${dir}/hook'; rm -f '${dir}/hook'; } ;; esac
exec sh -c "$1"
`,
  );
  chmodSync(exec, 0o755);
  for (const [name, cap] of [
    ["wide", null],
    ["dev", 1],
  ] as const) {
    addHost(db, {
      name,
      shell: "true",
      exec: `/bin/sh ${exec} {cmd}`,
      // The "remote" path is local: a plain fetch of it. `gate` (if present) holds the fetch open.
      fetch: `if [ -f '${dir}/gate' ]; then touch '${dir}/started-'$$; while [ -f '${dir}/gate' ]; do sleep 0.02; done; fi; if [ -f '${dir}/nofetch' ]; then exit 0; fi; if [ -f '${dir}/failfetch' ]; then echo 'ssh: no route' >&2; exit 128; fi; git fetch -q {cwd} HEAD`,
      repo: remote,
      max_sessions: cap,
    });
  }
  state = freshMockState();
  mux = installMux("tmux", mockTmux(state).executor);
});

afterEach(() => {
  mux.restore();
  db.close();
  rmFixtureDir(dir);
});

describe("collect", () => {
  it("fetches the worktree's HEAD, pins it under refs/mu/collect/<ws>/<agent>, records it, prints the exact sha", async () => {
    await remoteAgent("worker-1");
    const head = commitIn("worker-1", "a.txt");
    const r = await collect("worker-1");
    expect(r).toMatchObject({
      head,
      ref: ref("worker-1"),
      changed: true,
      merge: `git merge ${head}`,
    });
    expect(localRef("worker-1")).toBe(head);
    expect(getAgent(db, "worker-1", "auth")?.collectedHead).toBe(head);
    // The pin survives a gc of an otherwise unreferenced commit.
    gitIn(local, "gc", "-q", "--prune=now");
    expect(gitIn(local, "cat-file", "-t", head)).toBe("commit");
  });

  it("a remote hook harness worker (spec D11): its commits collect; its close is refused until its node can be read (u6)", async () => {
    const node = fakeRemoteNode(dir);
    addHost(db, {
      name: "hk",
      shell: "true",
      exec: node.exec,
      fetch: "git fetch -q {cwd} HEAD",
      repo: remote,
      max_sessions: null,
    });
    const row = await remoteAgent("worker-1", { host: "hk" });
    db.prepare(
      "UPDATE agents SET cli = 'claude', channel = 'hooks', remote_key = 'origin/auth.worker-1.0a' WHERE id = ?",
    ).run(row.incarnation);
    addTask(db, { workstream: "auth", localId: "t1", title: "t1" });
    await claimTask(db, "t1", { workstream: "auth", agentName: "worker-1" });
    // Before any turn has settled on the host: commits collect, close waits for a settled turn.
    const head = commitIn("worker-1", "a.txt");
    const r = await collect("worker-1");
    expect(r).toMatchObject({
      head,
      changed: true,
      close: { applied: false, task: null, reason: "its last turn has not ended" },
    });
    expect(getTask(db, "t1", "auth")?.status).toBe("IN_PROGRESS");
    // Once a turn with a CLOSE block settles on the host, collect applies it.
    node.emit("turn_stopped", { text: 'CLOSE: task=t1 evidence="tests green"\nREPORT:\ndone' });
    const r2 = await collect("worker-1");
    expect(r2).toMatchObject({
      head,
      changed: false,
      close: { applied: true, task: "t1" },
    });
    expect(getTask(db, "t1", "auth")?.status).toBe("CLOSED");
  });

  it("a pi worker's collect reads no node and carries no close", async () => {
    await remoteAgent("worker-1");
    commitIn("worker-1", "a.txt");
    expect((await collect("worker-1")).close).toBeUndefined();
  });

  it("is idempotent for an unchanged HEAD and advances for a new one", async () => {
    await remoteAgent("worker-1");
    const first = commitIn("worker-1", "a.txt");
    await collect("worker-1");
    expect(await collect("worker-1")).toMatchObject({ head: first, changed: false });
    const second = commitIn("worker-1", "b.txt");
    expect(await collect("worker-1")).toMatchObject({ head: second, changed: true });
    expect(localRef("worker-1")).toBe(second);
    expect(getAgent(db, "worker-1", "auth")?.collectedHead).toBe(second);
  });

  it("a worktree still at its base collects as unchanged", async () => {
    await remoteAgent("worker-1");
    expect(await collect("worker-1")).toMatchObject({ head: base, changed: false });
  });

  it("a failing fetch records nothing and pins nothing", async () => {
    await remoteAgent("worker-1");
    commitIn("worker-1", "a.txt");
    writeFileSync(join(dir, "failfetch"), "");
    const err = await collect("worker-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteCollectError);
    expect((err as Error).message).toContain("no route");
    expect(getAgent(db, "worker-1", "auth")?.collectedHead).toBeNull();
    expect(localRef("worker-1")).toBeUndefined();
    expect(listHostChannels(db, "wide")).toHaveLength(1); // only the pane's own
  });

  it("a fetch that exits 3 is a hand-back: exit 5, nothing recorded or pinned", async () => {
    await remoteAgent("a", { pane: false });
    db.prepare(
      "UPDATE host_profiles SET fetch = 'echo need key >&2; exit 3' WHERE name = 'wide'",
    ).run();
    const err = await collect("a").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostHandbackError);
    expect(err).toMatchObject({ field: "fetch", detail: "need key" });
    expect(classifyError(err)).toEqual({ label: "human needed", exitCode: 5 });
    expect(getAgent(db, "a", "auth")?.collectedHead).toBeNull();
    expect(localRef("a")).toBeUndefined();
  });

  it("a template that succeeds without fetching is refused, even with a stale FETCH_HEAD", async () => {
    await remoteAgent("worker-1");
    commitIn("worker-1", "a.txt");
    await collect("worker-1"); // leaves FETCH_HEAD in the local repo
    commitIn("worker-1", "b.txt");
    writeFileSync(join(dir, "nofetch"), "");
    const err = await collect("worker-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteCollectError);
    expect((err as Error).message).toMatch(/no commit/);
    expect(getAgent(db, "worker-1", "auth")?.collectedHead).not.toBeNull();
    expect(getAgent(db, "worker-1", "auth")?.collectedHead).toBe(localRef("worker-1"));
  });

  it("the fetch runs in the LOCAL repo, not the caller's directory", async () => {
    await remoteAgent("worker-1");
    const head = commitIn("worker-1", "a.txt");
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    const prev = process.cwd();
    process.chdir(elsewhere);
    try {
      await collect("worker-1");
    } finally {
      process.chdir(prev);
    }
    expect(localRef("worker-1")).toBe(head);
  });

  it("two agents collected at once each get their own commit (FETCH_HEAD is not shared)", async () => {
    await remoteAgent("worker-1");
    await remoteAgent("worker-2");
    const h1 = commitIn("worker-1", "one.txt");
    const h2 = commitIn("worker-2", "two.txt");
    const [r1, r2] = await Promise.all([collect("worker-1"), collect("worker-2")]);
    expect(r1.head).toBe(h1);
    expect(r2.head).toBe(h2);
    expect(localRef("worker-1")).toBe(h1);
    expect(localRef("worker-2")).toBe(h2);
  });

  it("a name replaced while the fetch runs is not recorded onto the replacement, and its pin is dropped", async () => {
    const old = await remoteAgent("worker-1");
    commitIn("worker-1", "a.txt");
    writeFileSync(join(dir, "gate"), "");
    const pending = collect("worker-1").catch((e: unknown) => e);
    await until(() => readdirSync(dir).some((f) => f.startsWith("started-")), "the fetch to start");
    db.prepare("DELETE FROM agents WHERE id = ?").run(old.incarnation);
    insertAgent(db, {
      name: "worker-1",
      workstream: "auth",
      paneId: "%99",
      host: "wide",
      repo: remote,
      cwd: wtPath("worker-1"),
      base,
    });
    rmSync(join(dir, "gate"));
    expect(await pending).toBeInstanceOf(AgentReplacedError);
    expect(getAgent(db, "worker-1", "auth")?.collectedHead).toBeNull();
    expect(localRef("worker-1")).toBeUndefined();
  });

  it("at --max-sessions 1 a live pane blocks it; once the pane is gone it works", async () => {
    await remoteAgent("worker-1", { host: "dev" });
    const head = commitIn("worker-1", "a.txt");
    await expect(collect("worker-1")).rejects.toThrow(/at --max-sessions 1/);
    state.panes.clear(); // the pane died: admission reclaims its channel
    expect((await collect("worker-1")).head).toBe(head);
    expect(listHostChannels(db, "dev")).toEqual([]);
  });
});

describe("close", () => {
  it("removes a clean worktree at its base with a real, non-forced `git worktree remove`", async () => {
    await remoteAgent("worker-1", { host: "dev" });
    const r = await close("worker-1");
    expect(r.worktree).toMatchObject({ action: "removed" });
    expect(existsSync(wtPath("worker-1"))).toBe(false);
    expect(gitIn(remote, "worktree", "list")).not.toContain("worker-1");
    expect(getAgent(db, "worker-1", "auth")).toBeUndefined();
    expect(listHostChannels(db, "dev")).toEqual([]);
  });

  it("removes a worktree whose HEAD was collected", async () => {
    await remoteAgent("worker-1");
    commitIn("worker-1", "a.txt");
    await collect("worker-1");
    expect((await close("worker-1")).worktree).toMatchObject({ action: "removed" });
    expect(existsSync(wtPath("worker-1"))).toBe(false);
  });

  it("a commit made after the collect refuses; the worktree and row stay; --discard does not override", async () => {
    await remoteAgent("worker-1");
    commitIn("worker-1", "a.txt");
    await collect("worker-1");
    const later = commitIn("worker-1", "b.txt");
    for (const over of [{}, { discard: true }]) {
      const err = await close("worker-1", over).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RemoteCloseRefusedError);
      expect((err as Error).message).toContain(later.slice(0, 12));
    }
    expect(existsSync(wtPath("worker-1"))).toBe(true);
    expect(getAgent(db, "worker-1", "auth")).toBeDefined();
  });

  it("uncommitted files refuse, with --keep-branch and --discard too", async () => {
    await remoteAgent("worker-1");
    writeFileSync(join(wtPath("worker-1"), "wip.txt"), "x");
    for (const over of [{}, { keepBranch: true }, { discard: true }]) {
      await expect(close("worker-1", over)).rejects.toMatchObject({ reason: "dirty" });
    }
    expect(existsSync(join(wtPath("worker-1"), "wip.txt"))).toBe(true);
    expect(getAgent(db, "worker-1", "auth")).toBeDefined();
  });

  it("--keep-branch makes mu/<ws>/<agent>-<sha12> at the observed HEAD in the remote repo, then removes the worktree", async () => {
    await remoteAgent("worker-1");
    const head = commitIn("worker-1", "a.txt");
    const r = await close("worker-1", { keepBranch: true });
    const branch = `mu/auth/worker-1-${head.slice(0, 12)}`;
    expect(r.worktree).toMatchObject({ action: "kept-branch", branch });
    expect(gitIn(remote, "rev-parse", `refs/heads/${branch}`)).toBe(head);
    expect(existsSync(wtPath("worker-1"))).toBe(false);
  });

  it("a branch of that name at another commit refuses and leaves the worktree", async () => {
    await remoteAgent("worker-1");
    const head = commitIn("worker-1", "a.txt");
    gitIn(remote, "branch", `mu/auth/worker-1-${head.slice(0, 12)}`, base);
    await expect(close("worker-1", { keepBranch: true })).rejects.toMatchObject({
      reason: "branch",
    });
    expect(existsSync(wtPath("worker-1"))).toBe(true);
    expect(getAgent(db, "worker-1", "auth")).toBeDefined();
  });

  it("a HEAD that moves between the check and the removal refuses, even with --keep-branch", async () => {
    await remoteAgent("worker-1");
    writeFileSync(
      join(dir, "hook"),
      `cd '${wtPath("worker-1")}' && echo m > moved.txt && git add . && git -c user.email=t@t -c user.name=t commit -q -m moved\n`,
    );
    await expect(close("worker-1")).rejects.toMatchObject({ reason: "moved" });
    expect(existsSync(wtPath("worker-1"))).toBe(true);
    expect(getAgent(db, "worker-1", "auth")).toBeDefined();
  });

  it("a path that is not a worktree of the profile's repo is never removed", async () => {
    await remoteAgent("worker-1");
    // Same commit as the base, so only the ownership check can refuse it.
    const foreign = join(dir, "foreign");
    gitIn(dir, "clone", "-q", remote, foreign);
    db.prepare("UPDATE agents SET cwd = ? WHERE name = 'worker-1'").run(foreign);
    await expect(close("worker-1")).rejects.toThrow(/not a worktree of/);
    expect(existsSync(join(foreign, "README"))).toBe(true);
  });

  it("an already-removed worktree closes as gone", async () => {
    await remoteAgent("worker-1");
    gitIn(remote, "worktree", "remove", wtPath("worker-1"));
    expect((await close("worker-1")).worktree).toMatchObject({ action: "gone" });
    expect(getAgent(db, "worker-1", "auth")).toBeUndefined();
  });
});

describe("rollback's remote removal (rr_fix_r3_close_v2 P1 c)", () => {
  it("a git status that fails (exit 128, empty stdout) is unknown: the tree and its files stay", async () => {
    gitIn(remote, "worktree", "add", "--detach", wtPath("worker-1"), base);
    writeFileSync(join(wtPath("worker-1"), "keep.txt"), "user's\n");
    gitIn(wtPath("worker-1"), "add", "keep.txt");
    // A corrupt index: HEAD still resolves to the base, `git status` exits 128.
    writeFileSync(gitIn(wtPath("worker-1"), "rev-parse", "--git-path", "index"), "junk");
    const gone = await removeRemoteWorktree(db, "wide", "rollback:auth/worker-1", {
      path: wtPath("worker-1"),
      base,
      root: remote,
    });
    expect(gone).toBe(false);
    expect(readFileSync(join(wtPath("worker-1"), "keep.txt"), "utf8")).toBe("user's\n");
  });

  it("a git status that fails while everything else works: still unknown, still kept", async () => {
    gitIn(remote, "worktree", "add", "--detach", wtPath("worker-1"), base);
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *' status '*) exit 128 ;; esac\nexec /usr/bin/git "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    db.prepare("UPDATE host_profiles SET exec = ? WHERE name = 'wide'").run(
      `PATH=${bin}:$PATH /bin/sh ${join(dir, "exec.sh")} {cmd}`,
    );
    const gone = await removeRemoteWorktree(db, "wide", "rollback:auth/worker-1", {
      path: wtPath("worker-1"),
      base,
      root: remote,
    });
    expect(gone).toBe(false);
    expect(existsSync(wtPath("worker-1"))).toBe(true);
  });

  it("a clean tree at its base is removed", async () => {
    gitIn(remote, "worktree", "add", "--detach", wtPath("worker-1"), base);
    const gone = await removeRemoteWorktree(db, "wide", "rollback:auth/worker-1", {
      path: wtPath("worker-1"),
      base,
      root: remote,
    });
    expect(gone).toBe(true);
    expect(existsSync(wtPath("worker-1"))).toBe(false);
  });
});

describe("round-2 fences", () => {
  it("an unchanged collect still fences the incarnation, and leaves the earlier pin alone", async () => {
    const old = await remoteAgent("worker-1");
    const head = commitIn("worker-1", "a.txt");
    await collect("worker-1");
    writeFileSync(join(dir, "gate"), "");
    const pending = collect("worker-1").catch((e: unknown) => e);
    await until(() => readdirSync(dir).some((f) => f.startsWith("started-")), "the fetch to start");
    db.prepare("DELETE FROM agents WHERE id = ?").run(old.incarnation);
    insertAgent(db, {
      name: "worker-1",
      workstream: "auth",
      paneId: "%99",
      host: "wide",
      repo: remote,
      cwd: wtPath("worker-1"),
      base,
    });
    rmSync(join(dir, "gate"));
    expect(await pending).toBeInstanceOf(AgentReplacedError);
    expect(getAgent(db, "worker-1", "auth")?.collectedHead).toBeNull();
    expect(localRef("worker-1")).toBe(head);
  });

  it("a failed collect restores the previous pin instead of dropping it", async () => {
    const old = await remoteAgent("worker-1");
    const first = commitIn("worker-1", "a.txt");
    await collect("worker-1");
    commitIn("worker-1", "b.txt");
    writeFileSync(join(dir, "gate"), "");
    const pending = collect("worker-1").catch((e: unknown) => e);
    await until(() => readdirSync(dir).some((f) => f.startsWith("started-")), "the fetch to start");
    db.prepare("UPDATE agents SET cwd = ? WHERE id = ?").run(wtPath("worker-2"), old.incarnation);
    rmSync(join(dir, "gate"));
    expect(await pending).toBeInstanceOf(AgentReplacedError);
    expect(localRef("worker-1")).toBe(first);
    expect(getAgent(db, "worker-1", "auth")?.collectedHead).toBe(first);
  });

  it("a replacement that lands after the observation is caught before anything is removed", async () => {
    const old = await remoteAgent("worker-1");
    writeFileSync(join(dir, "gate-remove"), "");
    writeFileSync(
      join(dir, "exec.sh"),
      `#!/bin/sh\ncase "$1" in *MU_STATE*) sh -c "$1"; touch '${dir}/observed'; while [ -f '${dir}/gate-remove' ]; do sleep 0.02; done; exit 0 ;; esac\nexec sh -c "$1"\n`,
    );
    const pending = close("worker-1").catch((e: unknown) => e);
    await until(() => existsSync(join(dir, "observed")), "the observation");
    db.prepare("DELETE FROM agents WHERE id = ?").run(old.incarnation);
    insertAgent(db, {
      name: "worker-1",
      workstream: "auth",
      paneId: "%99",
      host: "wide",
      repo: remote,
      cwd: wtPath("worker-1"),
      base,
    });
    rmSync(join(dir, "gate-remove"));
    expect(await pending).toBeInstanceOf(AgentReplacedError);
    expect(existsSync(wtPath("worker-1"))).toBe(true);
  });

  it("--keep-branch never moves an existing branch, and the removal leaves no aside tree", async () => {
    await remoteAgent("worker-1");
    const head = commitIn("worker-1", "a.txt");
    const out = await close("worker-1", { keepBranch: true });
    expect(out.worktree?.action).toBe("kept-branch");
    expect(gitIn(remote, "rev-parse", `refs/heads/${out.worktree?.branch}`)).toBe(head);
    expect(readdirSync(join(dir, "wts"))).toEqual([]);
  });
});

// Close proves QUIESCENCE, not a lock (reftable ignores HEAD.lock): the tree is
// renamed aside, no process may have its cwd or an open file under it, then
// HEAD and cleanliness are re-checked with plain git. Both ref backends.
const REFTABLE = gitSupportsReftable();
describe.each([
  ["files", true],
  ["reftable", REFTABLE],
] as const)("close quiescence, %s refs", (format, supported) => {
  const holders: ChildProcess[] = [];
  const wt = (): string => wtPath("worker-1");
  const aside = (id: number): string => asideOf(wt(), id);
  const gitShim = (body: string): void => {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${body}\nexec /usr/bin/git "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    db.prepare("UPDATE host_profiles SET exec = ? WHERE name = 'wide'").run(
      `PATH=${bin}:$PATH /bin/sh ${join(dir, "exec.sh")} {cmd}`,
    );
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** A process whose cwd (or an open fd, with `fd`) is inside the tree, living `secs`. */
  async function holder(how: "cwd" | "fd", secs = 60): Promise<number> {
    const ready = join(dir, `holder-${holders.length}`);
    const script =
      how === "cwd"
        ? `cd '${wt()}' && : > '${ready}' && exec sleep ${secs}`
        : `exec 3< '${wt()}/README'; cd /; : > '${ready}'; exec sleep ${secs}`;
    const child = spawn("sh", ["-c", script], { stdio: "ignore" });
    holders.push(child);
    const pid = child.pid ?? 0;
    await until(() => existsSync(ready), "the holder to start");
    return pid;
  }

  beforeEach(() => {
    setRemoteSettleForTests(0);
    if (!supported) return;
    for (const d of [remote, local]) rmSync(d, { recursive: true, force: true });
    mkdirSync(remote);
    copyGitFixture(remote, { refFormat: format });
    base = gitIn(remote, "rev-parse", "HEAD");
    gitIn(dir, "clone", "-q", remote, local);
  });
  afterEach(() => {
    setRemoteSettleForTests(null);
    for (const h of holders.splice(0)) h.kill("SIGKILL");
  });

  const it_ = supported ? it : it.skip;
  it_(`the repo really uses ${format} refs`, () => {
    expect(existsSync(join(remote, ".git", "reftable"))).toBe(format === "reftable");
  });

  it_("a clean tree at its base is removed, leaving no aside", async () => {
    await remoteAgent("worker-1");
    expect((await close("worker-1")).worktree).toMatchObject({ action: "removed" });
    expect(readdirSync(join(dir, "wts"))).toEqual([]);
  });

  it_(
    "a commit landing before the removal refuses as moved, also with --keep-branch; nothing is lost",
    async () => {
      await remoteAgent("worker-1");
      writeFileSync(
        join(dir, "hook"),
        `cd '${wt()}' && echo m > moved.txt && git add . && git -c user.email=t@t -c user.name=t commit -q -m moved\n`,
      );
      await expect(close("worker-1", { keepBranch: true })).rejects.toMatchObject({
        reason: "moved",
      });
      expect(existsSync(wt())).toBe(true);
      expect(readdirSync(join(dir, "wts"))).toEqual(["worker-1"]);
      expect(gitIn(wt(), "rev-parse", "HEAD")).not.toBe(base);
      expect(getAgent(db, "worker-1", "auth")).toBeDefined();
    },
  );

  it_("a file written after the observation refuses as dirty, with --keep-branch too", async () => {
    await remoteAgent("worker-1");
    writeFileSync(join(dir, "hook"), `echo x > '${wt()}/late.txt'\n`);
    await expect(close("worker-1", { keepBranch: true })).rejects.toMatchObject({
      reason: "dirty",
    });
    expect(existsSync(join(wt(), "late.txt"))).toBe(true);
    expect(readdirSync(join(dir, "wts"))).toEqual(["worker-1"]);
  });

  it_.each(["cwd", "fd"] as const)(
    "a process with its %s inside the tree is refused, never removed, naming the pid",
    async (how) => {
      await remoteAgent("worker-1");
      const pid = await holder(how);
      const err = await close("worker-1", { keepBranch: true }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RemoteCloseRefusedError);
      expect((err as RemoteCloseRefusedError).reason).toBe("held");
      expect((err as Error).message).toContain(`process ${pid}`);
      expect((err as Error).message).not.toContain("\n");
      expect(readdirSync(join(dir, "wts"))).toEqual(["worker-1"]);
      expect(gitIn(remote, "worktree", "list")).toContain(wt());
      expect(getAgent(db, "worker-1", "auth")).toBeDefined();
      // Once the holder is gone the same close finishes.
      holders.pop()?.kill("SIGKILL");
      await until(() => !alive(pid), "the holder to die");
      expect((await close("worker-1")).worktree).toMatchObject({ action: "removed" });
    },
  );

  it_(
    "a holder that leaves within the re-check window is waited out in the same exec",
    async () => {
      await remoteAgent("worker-1");
      setRemoteSettleForTests(5);
      const pid = await holder("cwd", 1);
      const leases = (): number =>
        (db.prepare("SELECT COUNT(*) AS n FROM host_channels").get() as { n: number }).n;
      expect((await close("worker-1")).worktree).toMatchObject({ action: "removed" });
      expect(alive(pid)).toBe(false);
      expect(readdirSync(join(dir, "wts"))).toEqual([]);
      expect(leases()).toBe(0);
    },
  );

  it_("a holder that outlasts the window is refused by command and age", async () => {
    await remoteAgent("worker-1");
    setRemoteSettleForTests(1);
    const pid = await holder("cwd");
    const err = await close("worker-1").catch((e: unknown) => e);
    expect((err as RemoteCloseRefusedError).reason).toBe("held");
    expect((err as Error).message).toMatch(
      new RegExp(
        `process ${pid} \\(sleep 60, \\d+s old\\) on wide is still inside ${wt()}; nothing was removed`,
      ),
    );
    expect(readdirSync(join(dir, "wts"))).toEqual(["worker-1"]);
  });

  it_(
    "a close killed right after the move is resumed by the retry, never reported gone",
    async () => {
      const row = await remoteAgent("worker-1");
      const head = commitIn("worker-1", "a.txt");
      gitShim(
        `case " $* " in *' worktree move '*mu-removing*) if [ ! -f '${dir}/crashed' ]; then /usr/bin/git "$@"; touch '${dir}/crashed'; kill -9 $PPID; exit 0; fi ;; esac`,
      );
      const first = await close("worker-1", { keepBranch: true }).catch((e: unknown) => e);
      expect(first).toBeInstanceOf(RemoteCloseRefusedError);
      expect(existsSync(aside(row.incarnation))).toBe(true);
      expect(existsSync(wt())).toBe(false);
      expect(getAgent(db, "worker-1", "auth")).toBeDefined();
      const second = await close("worker-1", { keepBranch: true });
      expect(second.worktree).toMatchObject({
        action: "kept-branch",
        branch: `mu/auth/worker-1-${head.slice(0, 12)}`,
      });
      expect(gitIn(remote, "rev-parse", `refs/heads/${second.worktree?.branch}`)).toBe(head);
      expect(readdirSync(join(dir, "wts"))).toEqual([]);
      expect(getAgent(db, "worker-1", "auth")).toBeUndefined();
    },
  );

  it_(
    "after a crash, work added meanwhile makes the retry refuse with the tree back in place",
    async () => {
      const row = await remoteAgent("worker-1");
      gitShim(
        `case " $* " in *' worktree move '*mu-removing*) if [ ! -f '${dir}/crashed' ]; then /usr/bin/git "$@"; touch '${dir}/crashed'; kill -9 $PPID; exit 0; fi ;; esac`,
      );
      await expect(close("worker-1")).rejects.toBeInstanceOf(RemoteCloseRefusedError);
      writeFileSync(join(aside(row.incarnation), "wip.txt"), "x");
      await expect(close("worker-1")).rejects.toMatchObject({ reason: "dirty" });
      expect(existsSync(join(wt(), "wip.txt"))).toBe(true);
      expect(existsSync(aside(row.incarnation))).toBe(false);
      expect(getAgent(db, "worker-1", "auth")).toBeDefined();
    },
  );

  it_(
    "a HEAD kept only by a branch that is deleted before the removal refuses; the commit stays",
    async () => {
      const row = await remoteAgent("worker-1", { pane: false });
      const head = commitIn("worker-1", "w.txt");
      gitIn(remote, "branch", "feature", head);
      const agent = getAgent(db, "worker-1", "auth");
      if (agent === undefined) throw new Error("no row");
      const err = await closeRemoteWorktree(db, agent, {
        keepBranch: true,
        beforeRemove: () => gitIn(remote, "branch", "-D", "feature"),
      }).catch((e: unknown) => e);
      expect(err).toMatchObject({ reason: "uncollected" });
      expect((err as Error).message).toMatch(/no longer on any branch/);
      expect(existsSync(wt())).toBe(true);
      expect(existsSync(aside(row.incarnation))).toBe(false);
      expect(gitIn(wt(), "rev-parse", "HEAD")).toBe(head);
      // Still on the branch: removed with no branch made.
      gitIn(remote, "branch", "feature", head);
      expect((await closeRemoteWorktree(db, agent, {})).action).toBe("removed");
    },
  );

  it_("an aside beside a live path is never guessed at: refuse, remove nothing", async () => {
    const row = await remoteAgent("worker-1");
    mkdirSync(aside(row.incarnation));
    await expect(close("worker-1")).rejects.toBeInstanceOf(RemoteCloseRefusedError);
    expect(existsSync(wt())).toBe(true);
    expect(getAgent(db, "worker-1", "auth")).toBeDefined();
  });

  it_("a host that can neither read /proc nor run lsof refuses; the tree is put back", async () => {
    const row = await remoteAgent("worker-1", { pane: false });
    const agent = getAgent(db, "worker-1", "auth");
    if (agent === undefined) throw new Error("no row");
    const err = await closeRemoteWorktree(db, agent, {
      probe: { proc: "/nonexistent-proc", lsof: "/nonexistent-lsof" },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteCloseRefusedError);
    expect((err as Error).message).toMatch(/neither \/proc nor lsof/);
    expect((err as Error).message).toContain("--force");
    expect(existsSync(wt())).toBe(true);
    expect(existsSync(aside(row.incarnation))).toBe(false);
    // --force reaches the host: the caller asserts nothing uses the tree.
    const r = await closeRemoteWorktree(db, agent, {
      probe: { proc: "/nonexistent-proc", lsof: "/nonexistent-lsof" },
      force: true,
    });
    expect(r.action).toBe("removed");
    expect(r.warnings?.join("\n")).toMatch(/neither \/proc nor lsof/);
    expect(existsSync(wt())).toBe(false);
  });

  it_("a held tree names --force, and agent close --force removes it with a warning", async () => {
    await remoteAgent("worker-1");
    const pid = await holder("cwd");
    const err = await close("worker-1").catch((e: unknown) => e);
    expect((err as RemoteCloseRefusedError).reason).toBe("held");
    expect((err as Error).message).toContain("--force");
    const r = await closeAgent(db, "worker-1", { workstream: "auth", force: true });
    expect(r.worktree?.action).toBe("removed");
    expect(r.worktree?.warnings?.join("\n")).toContain(`process ${pid}`);
    expect(existsSync(wt())).toBe(false);
  });

  const lsofHere = spawnLsof();
  // Registered for the files format only (not skipped for reftable: a permanent
  // skip hides real ones in the count).
  if (format === "files") {
    (supported && lsofHere ? it : it.skip)("with no /proc, lsof finds the holder", async () => {
      await remoteAgent("worker-1", { pane: false });
      await holder("cwd");
      const agent = getAgent(db, "worker-1", "auth");
      if (agent === undefined) throw new Error("no row");
      const err = await closeRemoteWorktree(db, agent, {
        probe: { proc: "/nonexistent-proc", lsof: "lsof" },
      }).catch((e: unknown) => e);
      expect((err as RemoteCloseRefusedError).reason).toBe("held");
      expect(existsSync(wt())).toBe(true);
    });

    it_(
      "known inherited-cwd daemons (conmon, ssh [mux]) warn without blocking, while open fds and other processes still refuse",
      async () => {
        const shimDir = join(dir, "quiesce-shims");
        mkdirSync(shimDir, { recursive: true });
        const fakeLsof = join(shimDir, "fake-lsof");
        const fakePs = join(shimDir, "ps");
        const lsofBody = join(shimDir, "lsof-extra");
        const psArgs = join(shimDir, "ps-args");
        // Emit the outer sh's own cwd (`S$$` check) plus whatever extra records the case writes.
        writeFileSync(
          fakeLsof,
          `#!/bin/sh\ngppid=$(/bin/ps -o ppid= -p "$PPID" | tr -d ' ')\nprintf 'p%s\\nfcwd\\nn/tmp\\np%s\\nfcwd\\nn/tmp\\n' "$PPID" "$gppid"\ncat ${JSON.stringify(lsofBody)}\n`,
        );
        chmodSync(fakeLsof, 0o755);
        writeFileSync(fakePs, `#!/bin/sh\ncat ${JSON.stringify(psArgs)}\n`);
        chmodSync(fakePs, 0o755);
        const oldPath = process.env.PATH;
        process.env.PATH = `${shimDir}:${oldPath ?? ""}`;
        try {
          // 1. conmon holding only cwd -> removed with warning.
          const row1 = await remoteAgent("worker-1", { pane: false });
          const aside1 = `${wt()}.mu-removing-${row1.incarnation}`;
          writeFileSync(lsofBody, `p8666\nfcwd\nn${aside1}\n`);
          writeFileSync(psArgs, "/usr/bin/conmon --api-version 1 -c 1c6bccb9\n");
          const r1 = await closeRemoteWorktree(db, row1, {
            probe: { proc: "/nonexistent-proc", lsof: fakeLsof },
          });
          expect(r1.action).toBe("removed");
          expect(r1.warnings).toEqual([expect.stringContaining("process 8666")]);
          expect(existsSync(wt())).toBe(false);

          // 2. ssh [mux] holding only cwd -> removed with warning.
          db.prepare("DELETE FROM agents").run();
          const row2 = await remoteAgent("worker-1", { pane: false });
          const aside2 = `${wt()}.mu-removing-${row2.incarnation}`;
          writeFileSync(lsofBody, `p34875\nfcwd\nn${aside2}\n`);
          writeFileSync(psArgs, "ssh: /home/u/.ssh/control/git@github.com:22 [mux]\n");
          const r2 = await closeRemoteWorktree(db, row2, {
            probe: { proc: "/nonexistent-proc", lsof: fakeLsof },
          });
          expect(r2.action).toBe("removed");
          expect(r2.warnings).toEqual([expect.stringContaining("process 34875")]);
          expect(existsSync(wt())).toBe(false);

          // 3. conmon holding an open file fd under the tree -> still refused!
          db.prepare("DELETE FROM agents").run();
          const row3 = await remoteAgent("worker-1", { pane: false });
          const aside3 = `${wt()}.mu-removing-${row3.incarnation}`;
          writeFileSync(lsofBody, `p8666\nf3r\nn${aside3}/file.txt\n`);
          writeFileSync(psArgs, "00:10 /usr/bin/conmon --api-version 1 -c 1c6bccb9\n");
          const err3 = await closeRemoteWorktree(db, row3, {
            probe: { proc: "/nonexistent-proc", lsof: fakeLsof },
          }).catch((e: unknown) => e);
          expect((err3 as RemoteCloseRefusedError).reason).toBe("held");
          expect(existsSync(wt())).toBe(true);

          // 4. non-daemon (bash) holding only cwd -> still refused!
          writeFileSync(lsofBody, `p9999\nfcwd\nn${aside3}\n`);
          writeFileSync(psArgs, "00:10 /bin/bash\n");
          const err4 = await closeRemoteWorktree(db, row3, {
            probe: { proc: "/nonexistent-proc", lsof: fakeLsof },
          }).catch((e: unknown) => e);
          expect((err4 as RemoteCloseRefusedError).reason).toBe("held");
          expect(existsSync(wt())).toBe(true);
        } finally {
          process.env.PATH = oldPath;
        }
      },
    );
  }
});

function spawnLsof(): boolean {
  try {
    execFileSync("lsof", ["-v"], { stdio: "ignore" });
    return true;
  } catch (e) {
    return (
      (e as { status?: number }).status !== undefined && (e as { code?: string }).code !== "ENOENT"
    );
  }
}

describe("the CLI", () => {
  it("agent collect fetches into the current directory's repo; outside a repo it is a usage error (exit 2)", async () => {
    await remoteAgent("worker-1");
    const head = commitIn("worker-1", "a.txt");
    const dbPath = join(dir, "mu.db");
    const prev = process.cwd();
    try {
      process.chdir(local);
      const r = await runCliJson(["agent", "collect", "worker-1", "-w", "auth", "--json"], dbPath);
      expect(r.error).toBeUndefined();
      expect(r.data).toMatchObject({ head, changed: true, merge: `git merge ${head}` });
      expect(localRef("worker-1")).toBe(head);
      process.chdir(tmpdir());
      const out = await runCliJson(
        ["agent", "collect", "worker-1", "-w", "auth", "--json"],
        dbPath,
      );
      expect(out.exitCode).toBe(2);
    } finally {
      process.chdir(prev);
    }
  });
});
