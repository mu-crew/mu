// Typed landing receipts (sync v3, slice 4, unit M3; src/landings.ts): the
// folded completion, write-time Git verification with full OIDs (R2-2), the
// replay, and `mu db forget`. Git is a fake runner over an in-memory commit
// graph (the fast tier runs no real git; test/landings.integration.test.ts does).

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertAgent } from "../src/agents.js";
import { forget, planForget } from "../src/compact.js";
import { type Db, openDb } from "../src/db.js";
import { TypedRecordInputError } from "../src/decisions.js";
import {
  type GitRunner,
  LandingCompletionStaleError,
  LandingGitError,
  LandingVerificationError,
  type RecordLandingOptions,
  readLandingCompletion,
  readLandingReceipts,
  recordLandingReceipt,
} from "../src/landings.js";
import { addTask } from "../src/tasks/edit.js";
import { TaskNotFoundError } from "../src/tasks/errors.js";
import { closeTask, setTaskStatus } from "../src/tasks/lifecycle.js";
import { withEnv } from "./_env.js";
import { rmFixtureDir } from "./_fs.js";
import { legacyHardTeardown } from "./_teardown.js";

let dir: string;
let db: Db;

const UNIT = "demo/unit" as const;
const oid = (c: string): string => c.repeat(40);
// base ← source ← (merged into) tip; base ← squash ← tip; base ← side (unlanded)
const BASE = oid("b");
const SOURCE = oid("c");
const SQUASH = oid("d");
const TIP = oid("e");
const SIDE = oid("f");

interface FakeRepo {
  parents: Map<string, string[]>;
  refs: Map<string, string>;
  calls: string[][];
  onShowRef?: (n: number) => void;
}

function fakeRepo(): FakeRepo {
  return {
    parents: new Map([
      [BASE, []],
      [SOURCE, [BASE]],
      [SQUASH, [BASE]],
      [TIP, [SQUASH, SOURCE]],
      [SIDE, [BASE]],
    ]),
    refs: new Map([["refs/heads/main", TIP]]),
    calls: [],
  };
}

function runner(repo: FakeRepo): GitRunner {
  let showRefs = 0;
  const reach = (from: string, to: string): boolean => {
    if (from === to) return true;
    return (repo.parents.get(from) ?? []).some((p) => reach(p, to));
  };
  return (_dir, args) => {
    repo.calls.push([...args]);
    const [cmd] = args;
    if (cmd === "show-ref") {
      const ref = String(args.at(-1));
      // Real git: --verify --quiet prints nothing and exits 1 for a missing ref;
      // without --quiet a missing ref exits 128, like an unreadable checkout.
      if (args.includes("--quiet")) return { status: repo.refs.has(ref) ? 0 : 1, stdout: "" };
      repo.onShowRef?.(showRefs++);
      const tip = repo.refs.get(ref);
      return tip === undefined ? { status: 128, stdout: "" } : { status: 0, stdout: `${tip}\n` };
    }
    if (cmd === "rev-parse") {
      const spec = String(args.at(-1))
        .replace(/\^\{commit\}$/, "")
        .toLowerCase();
      const hits = [...repo.parents.keys()].filter((k) => k.startsWith(spec));
      return hits.length === 1 ? { status: 0, stdout: `${hits[0]}\n` } : { status: 1, stdout: "" };
    }
    if (cmd === "merge-base") {
      return { status: reach(String(args[3]), String(args[2])) ? 0 : 1, stdout: "" };
    }
    return { status: 128, stdout: "" };
  };
}

let repo: FakeRepo;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-landings-"));
  db = openDb({ path: join(dir, "mu.db") });
  addTask(db, { workstream: "demo", localId: "unit", title: "unit" });
  repo = fakeRepo();
});

afterEach(() => {
  try {
    db.close();
  } catch {}
  rmFixtureDir(dir);
});

const close = () => closeTask(db, "unit", { workstream: "demo", evidence: "tests pass" });

const land = (over: Partial<RecordLandingOptions> = {}) =>
  recordLandingReceipt(db, {
    unit: UNIT,
    repo: "/abs/checkout",
    target: "main",
    targetSha: TIP.slice(0, 7).toUpperCase(),
    completion: readLandingCompletion(db, UNIT) ?? "000000000000001.000000.none",
    sourceSha: SOURCE.slice(0, 10),
    landedSha: SOURCE,
    baseSha: BASE.slice(0, 8),
    mode: "ancestor",
    author: "orch",
    git: runner(repo),
    ...over,
  });

const landingOps = (): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM ops WHERE entity = 'landing'").get() as { n: number }).n;

describe("readLandingCompletion", () => {
  it("is null until CLOSED/done, then the HLC of the closing put", () => {
    expect(readLandingCompletion(db, UNIT)).toBeNull();
    close();
    const hlc = (
      db
        .prepare(
          "SELECT hlc FROM ops WHERE entity = 'task' AND key = ? AND payload LIKE '%CLOSED%' ORDER BY hlc DESC",
        )
        .get(UNIT) as { hlc: string }
    ).hlc;
    expect(readLandingCompletion(db, UNIT)).toBe(hlc);
  });

  it("reopen clears it; a re-close is a new completion", () => {
    close();
    const first = readLandingCompletion(db, UNIT);
    setTaskStatus(db, "unit", "OPEN", { workstream: "demo" });
    expect(readLandingCompletion(db, UNIT)).toBeNull();
    close();
    const second = readLandingCompletion(db, UNIT);
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
  });

  it("an owner clear keeps it; a later owner assignment clears it", () => {
    close();
    const c = readLandingCompletion(db, UNIT);
    db.prepare("UPDATE tasks SET owner_id = NULL WHERE local_id = 'unit'").run();
    insertAgent(db, { name: "w", workstream: "demo", paneId: "%1" });
    expect(readLandingCompletion(db, UNIT)).toBe(c);
    db.prepare(
      "UPDATE tasks SET owner_id = (SELECT id FROM agents WHERE name = 'w') WHERE local_id = 'unit'",
    ).run();
    expect(readLandingCompletion(db, UNIT)).toBeNull();
  });

  it("CLOSED/wontfix -> done by a substate-only op is a new completion", () => {
    closeTask(db, "unit", { workstream: "demo", as: "wontfix", why: "not now" });
    expect(readLandingCompletion(db, UNIT)).toBeNull();
    closeTask(db, "unit", { workstream: "demo", as: "done", evidence: "did it after all" });
    const last = db
      .prepare("SELECT hlc, payload FROM ops WHERE entity = 'task' AND key = ? ORDER BY hlc DESC")
      .get(UNIT) as { hlc: string; payload: string };
    expect(JSON.parse(last.payload)).not.toHaveProperty("status");
    expect(readLandingCompletion(db, UNIT)).toBe(last.hlc);
  });

  it("a dead unit has none", () => {
    expect(readLandingCompletion(db, "demo/ghost")).toBeNull();
  });
});

describe("recordLandingReceipt", () => {
  beforeEach(() => close());

  it("stores full lowercase OIDs and the exact ref; one put; a retry replays", () => {
    const r = land();
    expect(r.replayed).toBe(false);
    expect(r.record).toMatchObject({
      unit: UNIT,
      targetRef: "refs/heads/main",
      targetSha: TIP,
      sourceSha: SOURCE,
      landedSha: SOURCE,
      baseSha: BASE,
      mode: "ancestor",
      author: "orch",
      legacyNote: null,
    });
    expect(Object.keys(r.record)).not.toContain("repo");
    const op = db
      .prepare("SELECT hlc, key, intent, payload FROM ops WHERE entity = 'landing'")
      .get() as Record<string, string>;
    expect(op).toMatchObject({
      hlc: r.hlc,
      key: `${UNIT}#${r.record.id}`,
      intent: "landing.record",
    });
    expect(JSON.stringify(JSON.parse(op.payload ?? "{}"))).not.toContain("checkout");
    // Replay: no new op, and no fresh branch check (the branch may have moved).
    repo.refs.set("refs/heads/main", SIDE);
    expect(land()).toMatchObject({ replayed: true, hlc: r.hlc });
    expect(landingOps()).toBe(1);
    expect(readLandingReceipts(db, UNIT).map((x) => x.id)).toEqual([r.record.id]);
  });

  it("attested: distinct source and landed, landed on the target", () => {
    const r = land({ mode: "attested", sourceSha: SIDE, landedSha: SQUASH });
    expect(r.record).toMatchObject({ mode: "attested", sourceSha: SIDE, landedSha: SQUASH });
  });

  it("refuses what Git cannot confirm, writing nothing", () => {
    const refusals: [Partial<RecordLandingOptions>, RegExp][] = [
      [{ targetSha: SQUASH }, /pinned/],
      [{ landedSha: SIDE, sourceSha: SIDE }, /not on refs\/heads\/main/],
      [{ baseSha: null }, /known base/],
      [{ sourceSha: SIDE }, /source = landed/],
      [{ baseSha: SOURCE }, /base\.\.source is empty/],
      [{ mode: "attested" }, /distinct/],
      [{ mode: "attested", sourceSha: BASE, landedSha: SQUASH, baseSha: SOURCE }, /behind base/],
      [{ landedSha: "0123456" }, /not a commit/],
      [{ target: "feature" }, /does not exist/],
    ];
    for (const [over, msg] of refusals) expect(() => land(over), JSON.stringify(over)).toThrow(msg);
    expect(() => land({ landedSha: "main" })).toThrow(TypedRecordInputError);
    expect(() => land({ target: "HEAD" })).toThrow(TypedRecordInputError);
    expect(() => land({ repo: "relative/path" })).toThrow(TypedRecordInputError);
    expect(() => land({ mode: "attested", sourceSha: SIDE, landedSha: SIDE })).toThrow(
      LandingVerificationError,
    );
    expect(landingOps()).toBe(0);
  });

  it("refuses a branch that moves during the check", () => {
    repo.onShowRef = (n) => {
      if (n === 1) repo.refs.set("refs/heads/main", SIDE);
    };
    expect(() => land()).toThrow(/moved/);
    expect(landingOps()).toBe(0);
  });

  it("unreadable Git is LandingGitError", () => {
    expect(() => land({ git: () => ({ status: null, stdout: "" }) })).toThrow(LandingGitError);
    // git ran but could not read the checkout (no such dir, not a repository).
    expect(() => land({ git: () => ({ status: 128, stdout: "" }) })).toThrow(LandingGitError);
  });

  it("refuses a stale completion and a dead unit", () => {
    const stale = readLandingCompletion(db, UNIT) ?? "";
    setTaskStatus(db, "unit", "OPEN", { workstream: "demo" });
    close();
    expect(() => land({ completion: stale })).toThrow(LandingCompletionStaleError);
    expect(() => land({ unit: "demo/ghost" })).toThrow(TaskNotFoundError);
  });

  it("lists only the current completion's receipts", () => {
    land();
    setTaskStatus(db, "unit", "OPEN", { workstream: "demo" });
    expect(readLandingReceipts(db, UNIT)).toEqual([]);
    close();
    expect(readLandingReceipts(db, UNIT)).toEqual([]);
    const again = land();
    expect(readLandingReceipts(db, UNIT).map((x) => x.id)).toEqual([again.record.id]);
  });

  it("forget drops the scope's receipts without an op", () => {
    land();
    legacyHardTeardown(db, "demo");
    forget(db, planForget(db, ["demo"]));
    expect(db.prepare("SELECT COUNT(*) AS n FROM landing_receipts").get()).toEqual({ n: 0 });
    expect(landingOps()).toBe(0);
  });
});

describe("s4fix_records: Git.tip and op context (sync #6, #7)", () => {
  beforeEach(() => close());

  it("a missing target ref is a refusal (4); an unreadable checkout at show-ref is LandingGitError (5)", () => {
    expect(() => land({ target: "feature" })).toThrow(LandingVerificationError);
    const real = runner(repo);
    const unreadableRefs: GitRunner = (d, args) =>
      args[0] === "show-ref" ? { status: 128, stdout: "" } : real(d, args);
    expect(() => land({ git: unreadableRefs })).toThrow(LandingGitError);
    expect(repo.calls.some((c) => c[0] === "show-ref" && c.includes("--quiet"))).toBe(true);
    expect(landingOps()).toBe(0);
  });

  it("stamps the unit's workstream into the op context: a managed worker's receipt is a worker op", async () => {
    insertAgent(db, { name: "w1", workstream: "demo", paneId: "%1" });
    const env: Record<string, string | undefined> = {
      MU_ACTOR_SESSION: "pi:w1",
      PI_SESSION_ID: undefined,
      MU_MANAGED_AGENT: "1",
      MU_WORKSTREAM: "demo",
      MU_AGENT_NAME: "w1",
      MU_ORCHESTRATOR: undefined,
      MU_DELEGATE: undefined,
    };
    const go = async (keys: string[]): Promise<void> => {
      const [k, ...rest] = keys;
      if (k === undefined) {
        land();
        return;
      }
      await withEnv(k, env[k], () => go(rest));
    };
    await go(Object.keys(env));
    expect(db.prepare("SELECT actor_role FROM ops WHERE entity = 'landing'").get()).toEqual({
      actor_role: "worker",
    });
  });
});
