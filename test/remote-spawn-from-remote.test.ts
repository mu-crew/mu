import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requestSha } from "../src/agents/receipts.js";
import { type Db, ensureWorkstream, openDb, spawnAgent } from "../src/index.js";
import { rmFixtureDir } from "./_fs.js";
import { runCliJson } from "./_runCli.js";

describe("--from-remote validation & receipt hashing", () => {
  let dir: string;
  let db: Db;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mu-from-remote-"));
    db = openDb({ path: join(dir, "mu.db") });
    ensureWorkstream(db, "auth");
  });

  afterEach(() => {
    db.close();
    rmFixtureDir(dir);
  });

  it("refuses --from-remote together with --from (exit 2)", async () => {
    const r = await runCliJson(
      [
        "agent",
        "spawn",
        "worker-1",
        "-w",
        "auth",
        "--host",
        "dev",
        "--worktree",
        "--from",
        "HEAD",
        "--from-remote",
        "main",
        "--json",
      ],
      join(dir, "mu.db"),
    );
    expect(r.exitCode).toBe(2);
    expect(r.doc.message).toContain("--from and --from-remote");
  });

  it("refuses --from-remote without --mule or --host --worktree (exit 2)", async () => {
    const r = await runCliJson(
      ["agent", "spawn", "worker-1", "-w", "auth", "--worktree", "--from-remote", "main", "--json"],
      join(dir, "mu.db"),
    );
    expect(r.exitCode).toBe(2);
    expect(r.doc.message).toContain("--from-remote requires --mule or --host with --worktree");
  });

  it("SDK spawnAgent validates fromRemote conflicts and placement", async () => {
    await expect(
      spawnAgent(db, {
        name: "worker-1",
        workstream: "auth",
        host: "dev",
        worktree: true,
        from: "HEAD",
        fromRemote: "main",
      }),
    ).rejects.toThrow(/--from and --from-remote/);
    await expect(
      spawnAgent(db, {
        name: "worker-1",
        workstream: "auth",
        worktree: true,
        fromRemote: "main",
      }),
    ).rejects.toThrow(/--from-remote requires --mule or --host with --worktree/);
  });

  it("requestSha includes fromRemote when set while keeping legacy hashes unchanged when omitted", () => {
    const base = requestSha({ name: "w", nextFree: false, text: "hi", host: "dev" });
    const withUndef = requestSha({
      name: "w",
      nextFree: false,
      text: "hi",
      host: "dev",
      fromRemote: undefined,
    });
    const withMain = requestSha({
      name: "w",
      nextFree: false,
      text: "hi",
      host: "dev",
      fromRemote: "main",
    });
    const withDev = requestSha({
      name: "w",
      nextFree: false,
      text: "hi",
      host: "dev",
      fromRemote: "dev",
    });
    expect(withUndef).toBe(base);
    expect(withMain).not.toBe(base);
    expect(withMain).not.toBe(withDev);
  });
});
