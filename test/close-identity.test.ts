// mural ask §17: an `agent.close` op names the closed agent's workstream and
// incarnation (`agent_id`, matching tasks.owner_id), so a namesake close in
// another workstream is told apart. Real SQLite, mocked tmux.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeAgent } from "../src/agents.js";
import { type Db, openDb } from "../src/db.js";
import { listLogs } from "../src/logs.js";
import { closePayload, readCloseRecord } from "../src/worktree.js";
import { insertTestAgent as insertAgent } from "./_agent-pane.js";
import { rmFixtureDir } from "./_fs.js";
import { installMux, type MuxHarness } from "./_mux.js";

const OK = { stdout: "", stderr: "", exitCode: 0 };
let dir: string;
let db: Db;
let mux: MuxHarness;
const stateKey = "MU_STATE_DIR";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-close-identity-"));
  process.env[stateKey] = dir;
  db = openDb({ path: join(dir, "mu.db") });
  mux = installMux("tmux", async () => OK);
});

afterEach(() => {
  mux.restore();
  try {
    db.close();
  } catch {}
  delete process.env[stateKey];
  rmFixtureDir(dir);
});

describe("agent.close names its workstream and incarnation", () => {
  it("two namesakes in workstreams x and w each record their own", async () => {
    const x = insertAgent(db, { name: "worker", workstream: "x", paneId: "%1" });
    const w = insertAgent(db, { name: "worker", workstream: "w", paneId: "%2" });
    expect(x.incarnation).not.toBe(w.incarnation);
    await closeAgent(db, "worker", { workstream: "x" });
    await closeAgent(db, "worker", { workstream: "w" });
    const all = [
      ...listLogs(db, { intent: "agent.close", workstream: "x" }),
      ...listLogs(db, { intent: "agent.close", workstream: "w" }),
    ].map(readCloseRecord);
    expect(all).toEqual([
      { name: "worker", workstream: "x", agentId: x.incarnation, landing: null },
      { name: "worker", workstream: "w", agentId: w.incarnation, landing: null },
    ]);
  });

  it("payloads from before the fields, and prose ones, read as null", () => {
    const row = (payload: string) => ({ intent: "agent.close", payload });
    expect(readCloseRecord(row(closePayload("agent close p (pane=%1)", "p", undefined)))).toEqual({
      name: "p",
      workstream: null,
      agentId: null,
      landing: null,
    });
    expect(readCloseRecord(row('{"text":"t","name":"p","landing":null}'))).toEqual({
      name: "p",
      workstream: null,
      agentId: null,
      landing: null,
    });
    expect(readCloseRecord(row("agent close p (pane=%1)"))).toBeNull();
    expect(readCloseRecord({ intent: "task.close", payload: "{}" })).toBeNull();
  });
});
