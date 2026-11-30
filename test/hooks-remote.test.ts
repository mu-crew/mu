import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readRemoteHooks, resetRemoteHooksCacheForTests } from "../src/channels/hooks-remote.js";
import { type Db, openDb } from "../src/db.js";
import {
  REMOTE_TURN_IDENTITY,
  readTurnRecord,
  recordStop,
  syncTurnRecord,
} from "../src/hook-record.js";
import { runRecordHook, runStopHook } from "../src/hook-stop.js";
import { addHost } from "../src/hosts.js";
import { type FakeRemoteNode, fakeRemoteNode } from "./_fake-remote-node.js";
import { rmFixtureDir } from "./_fs.js";
import { runCli } from "./_runCli.js";

let dir: string;
let db: Db;
let node: FakeRemoteNode;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-hooks-remote-"));
  db = openDb({ path: join(dir, "mu.db") });
  node = fakeRemoteNode(dir);
  addHost(db, {
    name: "dev",
    shell: "echo {env} -- {cmd}",
    exec: node.exec,
    fetch: "true",
    repo: null,
    max_sessions: null,
  });
});

afterEach(() => {
  resetRemoteHooksCacheForTests();
  db.close();
  rmFixtureDir(dir);
});

describe("remote host Stop / record hooks (u6_remote)", () => {
  it("runStopHook records a remote worker's turn under REMOTE_TURN_IDENTITY and allows without blocking", async () => {
    const key = "mac/auth.worker-1.abc123";
    const d = await runStopHook(
      db,
      "claude",
      { session_id: "s-rem", last_assistant_message: "remote answer" },
      {},
      {
        table: () => null,
        env: { MU_REMOTE: "1", MU_REMOTE_KEY: key, MU_AGENT_CLI: "claude" },
      },
    );
    expect(d).toEqual({ decision: "allow", why: "remote worker recorded" });
    expect(readTurnRecord(db, { paneId: key, identity: REMOTE_TURN_IDENTITY })).toMatchObject({
      sessionId: "s-rem",
      turns: 1,
      lastText: "remote answer",
      lastTextTurn: 1,
    });
  });

  it("runRecordHook records muse Stop and cursor-agent text for remote workers via anchor remote_key", () => {
    const key = "mac/auth.muse-1.def456";
    const table = new Map([
      [10, { pid: 10, ppid: 1, started: 100, args: "muse" }],
      [20, { pid: 20, ppid: 10, started: 101, args: "mu hook record muse" }],
    ]);
    runRecordHook(
      db,
      "muse",
      { session_id: "s-muse", last_assistant_message: "muse remote" },
      {
        table: () => table,
        self: 20,
        anchor: (row) =>
          row.pid === 10
            ? {
                agent_name: "muse-1",
                workstream: "auth",
                cli: "muse",
                orchestrator: false,
                remote_key: key,
              }
            : null,
        env: {},
      },
    );
    expect(readTurnRecord(db, { paneId: key, identity: REMOTE_TURN_IDENTITY })).toMatchObject({
      sessionId: "s-muse",
      turns: 1,
      lastText: "muse remote",
    });
  });
});

describe("readRemoteHooks: syncs remote hook_turns into local DB via mu hook turn", () => {
  const agent = {
    name: "w1",
    workstreamName: "auth",
    paneId: "%9",
    paneIdentity: "srv-1",
    harness: "claude",
    host: "dev",
    key: "mac/auth.w1.nonce",
  };

  it("returns ok with unclaimed snapshot when remote has no turn yet, then syncs turn_stopped into local hook_turns", async () => {
    const first = await readRemoteHooks(db, agent);
    expect(first).toMatchObject({ ok: true, snapshot: { claimed: false, runCount: null } });
    expect(readTurnRecord(db, { paneId: "%9", identity: "srv-1" })).toBeUndefined();

    node.emit("turn_stopped", { session_id: "s-rem-1", text: "finished remotely" });
    const second = await readRemoteHooks(db, agent);
    expect(second).toMatchObject({
      ok: true,
      snapshot: {
        claimed: true,
        sessionId: "s-rem-1",
        runCount: 1,
        lastText: "finished remotely",
        textTied: true,
      },
    });
    expect(readTurnRecord(db, { paneId: "%9", identity: "srv-1" })).toMatchObject({
      sessionId: "s-rem-1",
      turns: 1,
      lastText: "finished remotely",
      lastTextTurn: 1,
    });
  });

  it("reuses a fresh cached read within maxAgeMs without a second host exec", async () => {
    await readRemoteHooks(db, agent);
    const calls = node.execCalls().length;
    await readRemoteHooks(db, agent, { maxAgeMs: 5000 });
    expect(node.execCalls().length).toBe(calls);
  });

  it("returns ok:false with host reason when mu hook turn fails on the remote host", async () => {
    node.failReads(true);
    const res = await readRemoteHooks(db, agent);
    expect(res).toMatchObject({
      ok: false,
      reason: expect.stringContaining("mu hook turn failed"),
    });
  });

  it("parses the real `mu hook turn --json` CLI envelope and never rolls back turns on stale replies", async () => {
    const remoteDbPath = join(dir, "remote.db");
    const remoteDb = openDb({ path: remoteDbPath });
    try {
      recordStop(
        remoteDb,
        { paneId: agent.key, identity: REMOTE_TURN_IDENTITY },
        { session_id: "s-cli", last_assistant_message: "from real cli" },
      );
    } finally {
      remoteDb.close();
    }
    const cliRes = await runCli(["hook", "turn", agent.key, "--json"], remoteDbPath);
    expect(cliRes.exitCode ?? 0).toBe(0);
    // Feed the REAL CLI stdout through a host profile exec to prove wire compatibility.
    const outFile = join(dir, "cli-out.json");
    writeFileSync(outFile, cliRes.stdout);
    addHost(db, {
      name: "real-cli",
      shell: "true",
      exec: `cat '${outFile}'; : {cmd}`,
      fetch: "true",
      repo: null,
      max_sessions: null,
    });
    const r = await readRemoteHooks(db, { ...agent, host: "real-cli" });
    expect(r).toMatchObject({
      ok: true,
      snapshot: { claimed: true, sessionId: "s-cli", runCount: 1, lastText: "from real cli" },
    });
    // Monotone sync: a delayed turn-1 reply cannot roll back turn 2 in the same session.
    syncTurnRecord(
      db,
      { paneId: agent.paneId, identity: agent.paneIdentity },
      {
        sessionId: "s-cli",
        turns: 2,
        lastText: "turn 2",
        lastTextTurn: 2,
        updatedAt: Date.now() + 1000,
        generationId: null,
        pendingText: null,
      },
    );
    syncTurnRecord(
      db,
      { paneId: agent.paneId, identity: agent.paneIdentity },
      {
        sessionId: "s-cli",
        turns: 1,
        lastText: "stale turn 1",
        lastTextTurn: 1,
        updatedAt: Date.now(),
        generationId: null,
        pendingText: null,
      },
    );
    expect(
      readTurnRecord(db, { paneId: agent.paneId, identity: agent.paneIdentity }),
    ).toMatchObject({
      sessionId: "s-cli",
      turns: 2,
      lastText: "turn 2",
    });
  });
});
