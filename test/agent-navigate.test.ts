// `mu agent navigate <name> --entry <id> [--send <text|->]`: one fenced
// `navigate` ctl op to the agent's pi. A real unix-socket server stands in
// for the mu pi extension and records what it was asked.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertAgent } from "../src/agents.js";
import { setStdinReaderForTests } from "../src/cli/stdin.js";
import { ctlSocketPath } from "../src/ctl/path.js";
import { CTL_OPS, encode, LineDecoder } from "../src/ctl/protocol.js";
import { type Db, openDb } from "../src/db.js";
import { resetSleep, setSleepForTests } from "../src/tmux.js";
import { ensureWorkstream } from "../src/workstream.js";
import { helloReply, INC } from "./_ctl-ext.js";
import { installMux, type MuxHarness } from "./_mux.js";
import { runCli, runCliJson } from "./_runCli.js";

let dir: string;
let dbPath: string;
let db: Db;
let mux: MuxHarness;
let servers: Server[];
let seen: Record<string, unknown>[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mnav-"));
  dbPath = join(dir, "mu.db");
  db = openDb({ path: dbPath });
  ensureWorkstream(db, "auth");
  servers = [];
  seen = [];
  setSleepForTests(async () => {});
  mux = installMux("tmux", async () => ({ stdout: "", stderr: "", exitCode: 0 }));
});

afterEach(async () => {
  setStdinReaderForTests(null);
  mux.restore();
  resetSleep();
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function serve(
  answer: (req: Record<string, unknown>) => Record<string, unknown>,
  hello: Record<string, unknown> = helloReply(),
): Promise<void> {
  const path = ctlSocketPath("auth", "worker-1", dir);
  mkdirSync(dirname(path), { recursive: true });
  const server = createServer((sock) => {
    const dec = new LineDecoder();
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    sock.on("data", (chunk: string) => {
      for (const line of dec.push(chunk)) {
        const req = JSON.parse(line) as Record<string, unknown>;
        seen.push(req);
        sock.end(encode(req.op === "hello" ? hello : answer(req)));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(path, () => r()));
}

const ok = (over: Record<string, unknown> = {}) => ({
  v: 1,
  ok: true,
  state: "idle",
  since: 1,
  runs: 4,
  pending: false,
  incarnation: INC,
  ...over,
});

function piAgent(): void {
  insertAgent(db, { name: "worker-1", workstream: "auth", paneId: "%1", cli: "pi" });
}

describe("mu agent navigate", () => {
  it("sends one fenced navigate op and reports the result", async () => {
    piAgent();
    await serve(() => ok());
    const r = await runCliJson(
      ["agent", "navigate", "worker-1", "--entry", "e42", "--json", "-w", "auth"],
      dbPath,
    );
    expect(r.exitCode).toBeNull();
    expect(seen.map((q) => q.op)).toEqual(["hello", "navigate"]);
    expect(seen[1]).toEqual({ op: "navigate", entryId: "e42", expectIncarnation: INC });
    expect(r.data).toMatchObject({
      agent: "worker-1",
      workstream: "auth",
      entryId: "e42",
      transport: "ctl",
      state: "idle",
      runs: 4,
    });
  });

  it("--send - reads the prompt from stdin and carries a receipt", async () => {
    piAgent();
    setStdinReaderForTests(async () => "continue from here\n");
    await serve(() => ok({ state: "busy" }));
    const r = await runCliJson(
      ["agent", "navigate", "worker-1", "--entry", "u1", "--send", "-", "--json", "-w", "auth"],
      dbPath,
    );
    expect(r.exitCode).toBeNull();
    const nav = seen[1];
    expect(nav).toMatchObject({ op: "navigate", entryId: "u1", text: "continue from here" });
    expect(typeof nav?.msgId).toBe("string");
    expect(r.data).toMatchObject({ state: "busy", runs: 4, msgId: nav?.msgId });
  });

  it("busy is AgentBusyError; an unknown entry names pi's reason", async () => {
    piAgent();
    await serve((req) =>
      req.entryId === "busy"
        ? { v: 1, ok: false, error: "busy" }
        : { v: 1, ok: false, error: `entry ${String(req.entryId)} not found` },
    );
    const busy = await runCli(
      ["agent", "navigate", "worker-1", "--entry", "busy", "-w", "auth"],
      dbPath,
    );
    expect(busy.exitCode).not.toBeNull();
    expect(busy.stderr).toMatch(/busy/);
    const miss = await runCli(
      ["agent", "navigate", "worker-1", "--entry", "zz", "-w", "auth"],
      dbPath,
    );
    expect(miss.exitCode).toBe(1);
    expect(miss.stderr).toContain("entry zz not found");
  });

  it("an extension that predates navigate answers unknown op: outdated, nothing moved", async () => {
    piAgent();
    const ops = CTL_OPS.filter((o) => o !== "navigate");
    await serve(
      (req) => ({ v: 1, ok: false, error: `unknown op: ${String(req.op)}`, ops }),
      helloReply({ ops }),
    );
    const r = await runCli(
      ["agent", "navigate", "worker-1", "--entry", "e1", "-w", "auth"],
      dbPath,
    );
    expect(r.exitCode).not.toBeNull();
    expect(r.stderr).toMatch(/predates op navigate/);
    // One navigate (refused unacted), then a hello for the version in the error.
    expect(seen.filter((q) => q.op === "navigate")).toHaveLength(1);
  });

  it("a non-pi agent is a usage error (exit 2)", async () => {
    insertAgent(db, { name: "worker-1", workstream: "auth", paneId: "%1", cli: "claude" });
    const r = await runCli(
      ["agent", "navigate", "worker-1", "--entry", "e1", "-w", "auth"],
      dbPath,
    );
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/ctl channel/);
  });

  it("--entry is required and must be non-empty", async () => {
    piAgent();
    const r = await runCli(["agent", "navigate", "worker-1", "--entry", "", "-w", "auth"], dbPath);
    expect(r.exitCode).toBe(2);
  });
});
