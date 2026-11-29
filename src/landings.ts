// mu — typed **landing receipts** (sync v3, slice 4; docs/VOCABULARY.md §
// landing receipt): "this code unit's current completion landed on that
// branch as that commit", checked against Git when it is written.
//
// One receipt is one whole-record put (`landing` / `landing.record` /
// `<unit>#<id>`); the id is the lowercase SHA-256 of canonical
// `[entity, scope, body]` (src/decisions.ts, typedRecordId) and the HLC is the
// put occurrence. A receipt binds to the unit's folded COMPLETION: the HLC at
// which the task's folded (status, substate) entered CLOSED/done, cleared on
// leaving that pair or on a later non-null owner assignment
// (readLandingCompletion). No repository id: `--repo` only picks the checkout
// to inspect; no path enters the body (F8).
//
// WRITE-TIME GIT (R2-2). The target resolves to an exact `refs/heads/…` ref
// whose tip must equal the pinned `targetSha` before and after the checks;
// every OID resolves to a full 40-char lowercase SHA-1 commit. Both modes need
// landed ⊑ target. `ancestor`: source = landed, a known base, nonempty
// base..source. `attested`: source ≠ landed, and source is not at or behind a
// known base. Git runs argv-only, read-only, with inherited GIT_* scrubbed and
// replacement objects off. A receipt is history, not a verdict: readers
// re-verify against the current branch.

import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { type ActionContext, canonicalJson, type TaskKey } from "./action-context.js";
import type { Db } from "./db.js";
import {
  assertTypedTable,
  type OpHlc,
  opaqueProblem,
  parseScopeKey,
  requireLiveTask,
  TypedRecordInputError,
  taskHorizon,
  typedRecordId,
} from "./decisions.js";
import { compareHlc, nextHlc, parseHlc } from "./hlc.js";
import { withOpContext } from "./op-context.js";
import {
  DEFAULT_SUBSTATE,
  isTaskStatus,
  mapLegacyStatus,
  resolvePair,
  type TaskStatus,
} from "./tasks/status.js";

export interface LandingReceipt {
  id: string;
  unit: TaskKey;
  completion: OpHlc;
  targetRef: `refs/heads/${string}`;
  targetSha: string;
  baseSha: string | null;
  sourceSha: string;
  landedSha: string;
  mode: "ancestor" | "attested";
  author: string;
  legacyNote: OpHlc | null;
}

type LandingBody = Omit<LandingReceipt, "id" | "unit">;

/** The requested completion is not the unit's current one. Exit 4. */
export class LandingCompletionStaleError extends Error {
  override readonly name = "LandingCompletionStaleError";
  readonly exitCode = 4;
  constructor(
    readonly unit: TaskKey,
    readonly requested: string,
    readonly current: string | null,
  ) {
    super(
      `landing ${unit}: completion ${requested} is not the current one (${current ?? "none: the unit is not CLOSED/done"})`,
    );
  }
}

/** Git refused the receipt: a ref or object is missing or ambiguous, the
 *  branch moved, or an ancestry rule failed. Exit 4. */
export class LandingVerificationError extends Error {
  override readonly name = "LandingVerificationError";
  readonly exitCode = 4;
}

/** Git could not be run or read. Exit 5. */
export class LandingGitError extends Error {
  override readonly name = "LandingGitError";
  readonly exitCode = 5;
}

// ─── Completion ───────────────────────────────────────────────────────

type Scalar = string | number | null;

function fieldsOf(payload: string): Record<string, Scalar> {
  try {
    const v: unknown = JSON.parse(payload);
    if (v === null || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, Scalar> = {};
    for (const [k, x] of Object.entries(v))
      if (x === null || typeof x === "string" || typeof x === "number") out[k] = x;
    return out;
  } catch {
    return {};
  }
}

// Status normalization mirrors foldTask (src/fold.ts: knownStatus,
// carriedSubstate), applied to each prefix of the live puts.
function knownStatus(v: Scalar | undefined): TaskStatus | undefined {
  if (typeof v !== "string") return undefined;
  const legacy = mapLegacyStatus(v);
  if (legacy) return legacy.status;
  return isTaskStatus(v) ? v : undefined;
}

function carriedSubstate(f: Record<string, Scalar>): string | null {
  const { status, substate } = f;
  if (typeof status === "string") {
    const legacy = mapLegacyStatus(status);
    if (legacy) return legacy.substate;
    if (typeof substate !== "string" && isTaskStatus(status)) return DEFAULT_SUBSTATE[status];
  }
  return typeof substate === "string" ? substate : null;
}

function isLive(db: Db, unit: TaskKey): boolean {
  try {
    requireLiveTask(db, unit);
    return true;
  } catch {
    return false;
  }
}

/**
 * The HLC of the unit's current completion, or null: the unit is not live,
 * not CLOSED/done now, or no qualifying completion survives. Scans the live
 * task puts above the horizon in HLC order; entering CLOSED/done (including
 * CLOSED/wontfix → done by a substate-only op) sets it, leaving clears it,
 * and so does a later non-null `owner_id`. An owner CLEAR keeps it.
 */
export function readLandingCompletion(db: Db, unit: TaskKey): OpHlc | null {
  parseScopeKey("unit", unit);
  if (!isLive(db, unit)) return null;
  const horizon = taskHorizon(db, unit);
  const puts = db
    .prepare(
      `SELECT hlc, payload FROM ops WHERE entity = 'task' AND op = 'put' AND key = ?
          AND (? IS NULL OR hlc > ?) ORDER BY hlc`,
    )
    .all(unit, horizon, horizon) as { hlc: string; payload: string }[];
  let status: TaskStatus = "OPEN";
  let winner: string | null = null;
  let done = false;
  let completion: string | null = null;
  for (const p of puts) {
    const f = fieldsOf(p.payload);
    status = knownStatus(f.status) ?? status;
    winner = carriedSubstate(f) ?? winner;
    const pair = resolvePair(status, winner ?? DEFAULT_SUBSTATE[status]);
    const nowDone = pair?.status === "CLOSED" && pair.substate === "done";
    if (f.owner_id !== undefined && f.owner_id !== null) completion = null;
    if (!nowDone) completion = null;
    else if (!done) completion = p.hlc;
    done = nowDone;
  }
  return done ? completion : null;
}

// ─── Git ──────────────────────────────────────────────────────────────

export interface GitResult {
  /** Exit status; null when git could not run. */
  status: number | null;
  stdout: string;
}

/** Runs `git <args>` read-only in `repo`. Injectable for tests. */
export type GitRunner = (repo: string, args: readonly string[]) => GitResult;

/** The real runner: argv only, GIT_* scrubbed, no replacement objects. */
export const runGit: GitRunner = (repo, args) => {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  const r = spawnSync("git", ["--no-replace-objects", "-C", repo, ...args], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "" };
};

const OID_INPUT_RE = /^[0-9a-fA-F]{4,40}$/;
const FULL_OID_RE = /^[0-9a-f]{40}$/;

class Git {
  constructor(
    private readonly run: GitRunner,
    private readonly repo: string,
  ) {}

  private exec(args: readonly string[]): GitResult {
    const r = this.run(this.repo, args);
    if (r.status === null) throw new LandingGitError(`git could not run in ${this.repo}`);
    return r;
  }

  /** The tip of an exact ref (no DWIM), or a refusal. `--quiet` first:
   *  a missing ref exits 1 (a refusal, 4), while 128 is git failing to read
   *  the checkout (5); without it both exit 128. `--quiet` prints no hash,
   *  so a second call reads it. */
  tip(ref: string): string {
    const probe = this.exec(["show-ref", "--verify", "--quiet", ref]);
    if (probe.status === 128)
      throw new LandingGitError(`git cannot read a checkout at ${this.repo}`);
    if (probe.status !== 0) throw new LandingVerificationError(`${ref} does not exist`);
    const r = this.exec(["show-ref", "--verify", "--hash", ref]);
    const oid = r.stdout.trim();
    if (r.status !== 0 || oid === "")
      throw new LandingVerificationError(`${ref} vanished during the check`);
    if (!FULL_OID_RE.test(oid)) throw new LandingVerificationError(`${ref} is not a SHA-1 commit`);
    return oid;
  }

  /** A full lowercase SHA-1 commit for `what`, or a refusal. */
  commit(flag: string, oid: string): string {
    if (!OID_INPUT_RE.test(oid))
      throw new TypedRecordInputError(`${flag} ${JSON.stringify(oid)} is not a hex object id`);
    const r = this.exec([
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${oid}^{commit}`,
    ]);
    const full = r.stdout.trim().toLowerCase();
    // --quiet: a missing object exits 1; 128 is git failing to read the
    // checkout at all (no such directory, not a repository).
    if (r.status === 128) throw new LandingGitError(`git cannot read a checkout at ${this.repo}`);
    if (r.status !== 0 || full === "")
      throw new LandingVerificationError(
        `${flag} ${oid} is not a commit in this checkout (missing or ambiguous)`,
      );
    if (!FULL_OID_RE.test(full))
      throw new LandingVerificationError(
        `${flag} ${oid} is not a SHA-1 commit (SHA-256 repositories are unsupported)`,
      );
    if (!full.startsWith(oid.toLowerCase()))
      throw new LandingVerificationError(`${flag} ${oid} resolved to ${full}`);
    return full;
  }

  /** `a` is an ancestor of (or equal to) `b`. */
  isAncestor(a: string, b: string): boolean {
    const r = this.exec(["merge-base", "--is-ancestor", a, b]);
    if (r.status === 0) return true;
    if (r.status === 1) return false;
    throw new LandingGitError(`git merge-base --is-ancestor ${a} ${b} failed (exit ${r.status})`);
  }
}

// ─── Record and read ──────────────────────────────────────────────────

export interface RecordLandingOptions {
  unit: TaskKey;
  /** Absolute checkout root to inspect; never stored. */
  repo: string;
  /** A branch name or `refs/heads/<name>`. */
  target: string;
  targetSha: string;
  completion: OpHlc;
  sourceSha: string;
  landedSha: string;
  mode: "ancestor" | "attested";
  baseSha?: string | null;
  legacyNote?: OpHlc | null;
  author: string;
  actionContext?: ActionContext | null;
  /** Tests inject a fake; defaults to the real git. */
  git?: GitRunner;
}

export interface RecordLandingResult {
  record: LandingReceipt;
  replayed: boolean;
  hlc: OpHlc;
}

function hlcOrFail(flag: string, v: string): string {
  try {
    parseHlc(v);
    return v;
  } catch {
    throw new TypedRecordInputError(`${flag} ${JSON.stringify(v)} is not an HLC`);
  }
}

function targetRefOf(target: string): `refs/heads/${string}` {
  const name = target.startsWith("refs/heads/") ? target.slice("refs/heads/".length) : target;
  if (
    name === "" ||
    name === "HEAD" ||
    name.startsWith("refs/") ||
    /[\s\p{Cc}~^:?*[\\]|\.\.|@\{|\/\/|^\/|\/$|\.lock$|^-/u.test(name)
  )
    throw new TypedRecordInputError(`--target ${JSON.stringify(target)} is not a named branch`);
  return `refs/heads/${name}`;
}

const LANDING_KEYS = [
  "author",
  "baseSha",
  "completion",
  "landedSha",
  "legacyNote",
  "mode",
  "sourceSha",
  "targetRef",
  "targetSha",
] as const;
const OID = /^[0-9a-f]{40}$/;

/**
 * Why a stored landing body (the wire body: the receipt minus id and unit) is
 * not one the writer would produce, or undefined: exact keys, full lowercase
 * OIDs, a named-branch ref, HLCs, and the mode's body-level rules. The one
 * shape check for ingest and rebuild (src/apply.ts typedRecordOf); it needs no
 * live unit and no Git.
 */
export function landingBodyProblem(body: unknown): string | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body))
    return "body is not a JSON object";
  const b = body as Record<string, unknown>;
  const keys = Object.keys(b).sort();
  if (canonicalJson(keys) !== canonicalJson(LANDING_KEYS))
    return `landing fields are ${LANDING_KEYS.join(", ")}`;
  try {
    for (const k of ["targetSha", "sourceSha", "landedSha"] as const)
      if (typeof b[k] !== "string" || !OID.test(b[k])) return `${k} is not a full lowercase OID`;
    if (b.baseSha !== null && (typeof b.baseSha !== "string" || !OID.test(b.baseSha)))
      return "baseSha is not null or a full lowercase OID";
    if (typeof b.completion !== "string") return "completion is not an HLC";
    hlcOrFail("completion", b.completion);
    if (b.legacyNote !== null) {
      if (typeof b.legacyNote !== "string") return "legacyNote is not null or an HLC";
      hlcOrFail("legacyNote", b.legacyNote);
    }
    if (typeof b.targetRef !== "string" || targetRefOf(b.targetRef) !== b.targetRef)
      return "targetRef is not refs/heads/<branch>";
  } catch (err) {
    if (err instanceof TypedRecordInputError) return err.message;
    throw err;
  }
  const authorProblem = opaqueProblem("author", b.author);
  if (authorProblem !== undefined) return authorProblem;
  if (b.mode === "ancestor") {
    if (b.sourceSha !== b.landedSha) return "ancestor mode needs source = landed";
    if (b.baseSha === null) return "ancestor mode needs a known base";
  } else if (b.mode === "attested") {
    if (b.sourceSha === b.landedSha) return "attested mode needs distinct source and landed";
  } else return "mode is ancestor or attested";
  return undefined;
}

/** The live occurrence HLC of receipt `id` under `unit`, or undefined. */
function liveReceiptHlc(db: Db, unit: TaskKey, id: string): string | undefined {
  const horizon = taskHorizon(db, unit);
  const rows = db
    .prepare("SELECT hlc FROM landing_receipts WHERE unit_key = ? AND receipt_id = ? ORDER BY hlc")
    .all(unit, id) as { hlc: string }[];
  return rows.find((r) => horizon === null || compareHlc(r.hlc, horizon) > 0)?.hlc;
}

/**
 * Record a landing receipt after verifying it against Git (module comment).
 * An identical live receipt for the same completion is a replay (no new
 * assertion that the branch still holds it). The completion is rechecked
 * inside the write transaction; the writer reserves the HLC and inserts.
 */
export function recordLandingReceipt(db: Db, opts: RecordLandingOptions): RecordLandingResult {
  const { unit } = opts;
  const { workstream } = parseScopeKey("unit", unit);
  const authorProblem = opaqueProblem("--author", opts.author);
  if (authorProblem !== undefined) throw new TypedRecordInputError(authorProblem);
  if (!isAbsolute(opts.repo)) throw new TypedRecordInputError("--repo must be an absolute path");
  if (opts.mode !== "ancestor" && opts.mode !== "attested")
    throw new TypedRecordInputError("--mode is ancestor or attested");
  const completion = hlcOrFail("--completion", opts.completion);
  const legacyNote =
    opts.legacyNote === undefined || opts.legacyNote === null
      ? null
      : hlcOrFail("--legacy-note", opts.legacyNote);
  const targetRef = targetRefOf(opts.target);
  assertTypedTable(db, "landing_receipts");
  requireLiveTask(db, unit);
  const current = readLandingCompletion(db, unit);
  if (current !== completion) throw new LandingCompletionStaleError(unit, completion, current);

  const git = new Git(opts.git ?? runGit, opts.repo);
  const targetSha = git.commit("--target-sha", opts.targetSha);
  const sourceSha = git.commit("--source-sha", opts.sourceSha);
  const landedSha = git.commit("--landed-sha", opts.landedSha);
  const baseSha =
    opts.baseSha === undefined || opts.baseSha === null
      ? null
      : git.commit("--base-sha", opts.baseSha);
  const body: LandingBody = {
    completion,
    targetRef,
    targetSha,
    baseSha,
    sourceSha,
    landedSha,
    mode: opts.mode,
    author: opts.author,
    legacyNote,
  };
  const id = typedRecordId("landing", unit, body);
  const record: LandingReceipt = { id, unit, ...body };

  const prior = liveReceiptHlc(db, unit, id);
  if (prior === undefined) verifyLanding(git, record);

  return withOpContext(
    db,
    {
      intent: "landing.record",
      actor: opts.author,
      workstream,
      group: "new",
      ...(opts.actionContext !== undefined ? { actionContext: opts.actionContext } : {}),
    },
    () => {
      requireLiveTask(db, unit);
      const now = readLandingCompletion(db, unit);
      if (now !== completion) throw new LandingCompletionStaleError(unit, completion, now);
      const existing = liveReceiptHlc(db, unit, id);
      if (existing !== undefined) return { record, replayed: true, hlc: existing };
      if (prior !== undefined)
        throw new LandingVerificationError(
          `landing ${unit}: the receipt it replays vanished; retry`,
        );
      const hlc = nextHlc(db);
      db.prepare(
        "INSERT INTO landing_receipts (unit_key, receipt_id, hlc, body_json) VALUES (?, ?, ?, ?)",
      ).run(unit, id, hlc, canonicalJson(body));
      return { record, replayed: false, hlc };
    },
  );
}

/** The write-time Git rules (module comment); throws on the first failure. */
function verifyLanding(git: Git, r: LandingReceipt): void {
  const refuse = (msg: string): never => {
    throw new LandingVerificationError(`landing ${r.unit}: ${msg}`);
  };
  const tip = git.tip(r.targetRef);
  if (tip !== r.targetSha) refuse(`${r.targetRef} is at ${tip}, not the pinned ${r.targetSha}`);
  if (!git.isAncestor(r.landedSha, r.targetSha))
    refuse(`landed ${r.landedSha} is not on ${r.targetRef} at ${r.targetSha}`);
  if (r.mode === "ancestor") {
    if (r.sourceSha !== r.landedSha) refuse("ancestor mode needs source = landed");
    if (r.baseSha === null) refuse("ancestor mode needs a known base (--base-sha)");
    if (r.baseSha === r.sourceSha || git.isAncestor(r.sourceSha, r.baseSha as string))
      refuse(`base..source is empty (source ${r.sourceSha} is at or behind base ${r.baseSha})`);
  } else {
    if (r.sourceSha === r.landedSha)
      refuse("attested mode needs distinct source and landed commits");
    if (r.baseSha !== null && git.isAncestor(r.sourceSha, r.baseSha))
      refuse(`source ${r.sourceSha} is at or behind base ${r.baseSha}`);
  }
  if (git.tip(r.targetRef) !== r.targetSha) refuse(`${r.targetRef} moved during the check`);
}

/** The live receipts of the unit's CURRENT completion, oldest first (not a
 *  Git verdict: a reader re-verifies against the current branch). */
export function readLandingReceipts(db: Db, unit: TaskKey): LandingReceipt[] {
  parseScopeKey("unit", unit);
  assertTypedTable(db, "landing_receipts");
  const completion = readLandingCompletion(db, unit);
  if (completion === null) return [];
  const horizon = taskHorizon(db, unit);
  const rows = db
    .prepare(
      `SELECT receipt_id AS id, hlc, body_json FROM landing_receipts
        WHERE unit_key = ? AND json_extract(body_json, '$.completion') = ?
        ORDER BY hlc, receipt_id`,
    )
    .all(unit, completion) as { id: string; hlc: string; body_json: string }[];
  const seen = new Set<string>();
  const out: LandingReceipt[] = [];
  for (const row of rows) {
    if (horizon !== null && compareHlc(row.hlc, horizon) <= 0) continue;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    try {
      const body = JSON.parse(row.body_json) as LandingBody;
      if (landingBodyProblem(body) !== undefined) continue;
      if (typedRecordId("landing", unit, body) !== row.id) continue;
      out.push({ id: row.id, unit, ...body });
    } catch {}
  }
  return out;
}

/** Spec name for readLandingReceipts. */
export const listLandingReceipts = readLandingReceipts;
