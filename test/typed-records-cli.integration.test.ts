// `mu landing record` through the CLI against a real git checkout: success,
// replay, a Git refusal (exit 4) and an unreadable checkout (exit 5). The
// fast-tier CLI cases are in typed-records-cli.test.ts.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { readLandingCompletion } from "../src/landings.js";
import { addTask } from "../src/tasks/edit.js";
import { closeTask } from "../src/tasks/lifecycle.js";
import { rmFixtureDir } from "./_fs.js";
import { runCliJson } from "./_runCli.js";

let dir: string;
let repo: string;
let dbPath: string;
let completion: string;

const git = (...args: string[]): string =>
  execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trim();

const commit = (file: string): string => {
  writeFileSync(join(repo, file), file);
  git("add", file);
  git("commit", "-q", "-m", file);
  return git("rev-parse", "HEAD");
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-typed-cli-git-"));
  repo = join(dir, "repo");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  dbPath = join(dir, "mu.db");
  const db = openDb({ path: dbPath });
  addTask(db, { workstream: "demo", localId: "unit", title: "unit" });
  closeTask(db, "unit", { workstream: "demo", evidence: "ok" });
  completion = readLandingCompletion(db, "demo/unit") ?? "";
  db.close();
});

afterEach(() => {
  rmFixtureDir(dir);
});

const record = (opts: { repo?: string; tip: string; source: string; base: string }) =>
  runCliJson(
    [
      "landing",
      "record",
      "unit",
      "-w",
      "demo",
      "--repo",
      opts.repo ?? repo,
      "--target",
      "main",
      "--target-sha",
      opts.tip,
      "--completion",
      completion,
      "--source-sha",
      opts.source,
      "--landed-sha",
      opts.source,
      "--base-sha",
      opts.base,
      "--mode",
      "ancestor",
      "--author",
      "o",
      "--json",
    ],
    dbPath,
  );

describe("mu landing record with real git", () => {
  it("records a landed source with full OIDs, replays it, and lists it", async () => {
    const base = commit("a");
    const source = commit("b");
    const r = await record({ tip: source.slice(0, 10), source: source.slice(0, 10), base });
    expect(r.exitCode ?? 0).toBe(0);
    expect(r.data.replayed).toBe(false);
    expect(r.data.record).toMatchObject({
      unit: "demo/unit",
      completion,
      targetRef: "refs/heads/main",
      targetSha: source,
      sourceSha: source,
      landedSha: source,
      baseSha: base,
      mode: "ancestor",
    });
    const again = await record({ tip: source, source, base });
    expect(again.data).toEqual({ record: r.data.record, replayed: true });
    const list = await runCliJson(["landing", "list", "unit", "-w", "demo", "--json"], dbPath);
    expect(list.data).toEqual({ unit: "demo/unit", completion, receipts: [r.data.record] });
  });

  it("a source not on the target is a Git refusal: exit 4", async () => {
    const base = commit("a");
    git("checkout", "-q", "-b", "side");
    const side = commit("c");
    git("checkout", "-q", "main");
    const r = await record({ tip: base, source: side, base });
    expect(r.exitCode).toBe(4);
    expect(r.doc).toMatchObject({ error: "LandingVerificationError" });
  });

  it("a checkout git cannot read is exit 5", async () => {
    const empty = join(dir, "not-a-repo");
    mkdirSync(empty);
    const sha = "a".repeat(40);
    const r = await record({ repo: empty, tip: sha, source: sha, base: sha });
    expect(r.exitCode).toBe(5);
    expect(r.doc).toMatchObject({ error: "LandingGitError" });
  });
});
