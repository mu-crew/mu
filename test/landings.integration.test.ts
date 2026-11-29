// Landing receipts against a real git checkout (src/landings.ts runGit):
// abbreviated OIDs resolve to full lowercase SHA-1s, inherited GIT_* overrides
// are scrubbed, and ancestry refusals come from git itself.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import {
  LandingVerificationError,
  readLandingCompletion,
  recordLandingReceipt,
} from "../src/landings.js";
import { addTask } from "../src/tasks/edit.js";
import { closeTask } from "../src/tasks/lifecycle.js";
import { rmFixtureDir } from "./_fs.js";

let dir: string;
let repo: string;
let db: Db;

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
  dir = mkdtempSync(join(tmpdir(), "mu-landings-git-"));
  repo = join(dir, "repo");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  db = openDb({ path: join(dir, "mu.db") });
  addTask(db, { workstream: "demo", localId: "unit", title: "unit" });
  closeTask(db, "unit", { workstream: "demo", evidence: "ok" });
});

afterEach(() => {
  try {
    db.close();
  } catch {}
  rmFixtureDir(dir);
});

describe("recordLandingReceipt with real git", () => {
  it("records a fast-forwarded source and refuses an unlanded one", () => {
    const base = commit("a");
    git("checkout", "-q", "-b", "feature");
    const source = commit("b");
    git("checkout", "-q", "main");
    git("merge", "-q", "--ff-only", "feature");
    git("checkout", "-q", "-b", "side", base);
    const side = commit("c");
    const tip = git("rev-parse", "refs/heads/main");
    const completion = readLandingCompletion(db, "demo/unit") ?? "";
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = "/nonexistent"; // scrubbed by runGit
    try {
      const r = recordLandingReceipt(db, {
        unit: "demo/unit",
        repo,
        target: "main",
        targetSha: tip.slice(0, 9),
        completion,
        sourceSha: source.slice(0, 7),
        landedSha: source,
        baseSha: base,
        mode: "ancestor",
        author: "orch",
      });
      expect(r.record).toMatchObject({ targetSha: tip, sourceSha: source, baseSha: base });
      expect(() =>
        recordLandingReceipt(db, {
          unit: "demo/unit",
          repo,
          target: "main",
          targetSha: tip,
          completion,
          sourceSha: side,
          landedSha: side,
          baseSha: base,
          mode: "ancestor",
          author: "orch",
        }),
      ).toThrow(LandingVerificationError);
    } finally {
      const key = "GIT_DIR";
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    }
  });
});
