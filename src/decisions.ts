// mu — typed **decision sets** (sync v3, slice 4; docs/VOCABULARY.md § decision
// set): which arms of a Goal's set were kept, dropped or deferred, and why.
//
// One revision is one whole-record put (`decision` / `decision.record` /
// `<goal>#<id>`). The id is the lowercase SHA-256 of canonical JSON
// `[entity, scope, body]`; the HLC is the put OCCURRENCE (decision_sets has
// one row per occurrence), never part of the body or the id. Revisions form a
// DAG through sorted `parents`; a write is a CAS on the complete head set of
// its roster lane.
//
// LIVE READ. A live task in a live workstream first; then only occurrences
// strictly above the task horizon (the newest covering task or workstream
// tombstone, like the task and note folds) count, filtered BEFORE content ids
// are deduplicated. Within `(goal, setId)` revisions split into roster lanes
// (the canonical candidate list); a caller that knows its roster (mural's
// LAUNCH) selects that lane and the others are a foreign-roster diagnostic.
//
// R2-1: a revision whose parents are all present (live, valid, same lane) is
// ANCHORED; one with a missing or below-horizon parent is UNANCHORED. Only an
// anchored revision dominates its parents (an out-of-order child does not hide
// the heads it waits on). Heads = anchored undominated ∪ unanchored
// undominated tips. Any unanchored tip, or more than one head, is a
// reconcilable `conflict`: a revision naming `parents = heads` anchors itself
// and subsumes them. A parent in another set or roster lane (or the revision
// itself) is an incompatible link: the revision and its descendants are
// `invalid`, reported and never heads.

import { createHash } from "node:crypto";
import { type ActionContext, canonicalJson, type TaskKey } from "./action-context.js";
import type { Db } from "./db.js";
import { compareHlc, nextHlc, parseHlc } from "./hlc.js";
import { withCaptureSuppressed, withOpContext } from "./op-context.js";
import { TaskNotFoundError } from "./tasks/errors.js";
import { qualifiedRefProblem, workstreamNameProblem } from "./workstream-scope.js";

// ─── Shared typed-record plumbing (also read by src/landings.ts) ──────

/** A typed record's input has the wrong shape. Exit 2. */
export class TypedRecordInputError extends Error {
  override readonly name = "TypedRecordInputError";
  readonly exitCode = 2;
}

/** The DB predates typed records (schema < 15): the readers refuse rather
 *  than answer "no history". Exit 5. */
export class TypedRecordsUnavailableError extends Error {
  override readonly name = "TypedRecordsUnavailableError";
  readonly exitCode = 5;
  constructor(readonly table: string) {
    super(`this mu DB has no ${table} table (schema < 15): typed records are unavailable`);
  }
}

/** A decision write named parents that are not the lane's current heads. Exit 4. */
export class DecisionHeadsConflictError extends Error {
  override readonly name = "DecisionHeadsConflictError";
  readonly exitCode = 4;
  constructor(
    readonly goal: TaskKey,
    readonly setId: string,
    readonly parents: readonly DecisionId[],
    readonly heads: readonly DecisionId[],
  ) {
    super(
      `decision ${goal} set ${setId}: parents [${parents.join(", ")}] are not the current heads [${heads.join(", ")}]; reread and name every head`,
    );
  }
}

/** The largest canonical record accepted (bytes); larger is refused, never truncated. */
export const MAX_RECORD_BYTES = 256 * 1024;
/** The largest roster accepted. */
export const MAX_CANDIDATES = 512;
/** Opaque identifiers (set ids, entry ids, call ids) are bounded to this many bytes. */
const MAX_OPAQUE_BYTES = 128;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;

export const sha256Hex = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** A typed record's content id: lowercase SHA-256 of canonical `[entity, scope, body]`. */
export function typedRecordId(entity: "decision" | "landing", scope: string, body: object): string {
  return sha256Hex(canonicalJson([entity, scope, body]));
}

/** Why `value` is not a usable opaque identifier, or undefined. */
export function opaqueProblem(what: string, value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return `${what} must be a nonempty string`;
  if (Buffer.byteLength(value, "utf8") > MAX_OPAQUE_BYTES)
    return `${what} is longer than ${MAX_OPAQUE_BYTES} bytes`;
  if (/\p{Cc}/u.test(value)) return `${what} holds a control character`;
  return undefined;
}

const fail = (msg: string): never => {
  throw new TypedRecordInputError(msg);
};

/** `ws/id` split and validated by mu's ref rules, or a TypedRecordInputError. */
export function parseScopeKey(what: string, key: string): { workstream: string; localId: string } {
  const slash = key.indexOf("/");
  if (slash <= 0) fail(`${what} ${JSON.stringify(key)} must be <workstream>/<task-id>`);
  const problem = qualifiedRefProblem(key) ?? workstreamNameProblem(key.slice(0, slash), what);
  if (problem !== undefined) fail(problem);
  return { workstream: key.slice(0, slash), localId: key.slice(slash + 1) };
}

/** Throw TypedRecordsUnavailableError when `table` is missing (a pre-15 DB). */
export function assertTypedTable(db: Db, table: "decision_sets" | "landing_receipts"): void {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  if (row === undefined) throw new TypedRecordsUnavailableError(table);
}

/** Throw TaskNotFoundError (exit 3) unless `key` is a live task in a live workstream. */
export function requireLiveTask(db: Db, key: TaskKey): void {
  const { workstream, localId } = parseScopeKey("scope", key);
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM tasks t JOIN workstreams w ON w.id = t.workstream_id
        WHERE w.name = ? AND t.local_id = ?`,
    )
    .get(workstream, localId);
  if (row === undefined) throw new TaskNotFoundError(localId, workstream, key);
}

/** The newest tombstone covering task `key`: its own `del` or its
 *  workstream's, or null. Typed occurrences at or below it are dead. */
export function taskHorizon(db: Db, key: TaskKey): string | null {
  const { workstream } = parseScopeKey("scope", key);
  const row = db
    .prepare(
      `SELECT MAX(hlc) AS h FROM ops
        WHERE op = 'del' AND ((entity = 'task' AND key = ?) OR (entity = 'workstream' AND key = ?))`,
    )
    .get(key, workstream) as { h: string | null };
  return row.h;
}

const above = (hlc: string, horizon: string | null): boolean =>
  horizon === null || compareHlc(hlc, horizon) > 0;

/** `mu db forget`: drop the typed projections scoped under workstream `ws`
 *  (exact `ws/` key range, never a sibling like `ws-2`). Capture is
 *  suppressed: no tombstone, no op. Run inside forget's transaction. */
export function forgetTypedRecords(db: Db, ws: string): { decisions: number; landings: number } {
  const lo = `${ws}/`;
  const hi = `${ws}0`; // '0' is the byte after '/'
  return withCaptureSuppressed(db, () => ({
    decisions: db
      .prepare("DELETE FROM decision_sets WHERE goal_key >= ? AND goal_key < ?")
      .run(lo, hi).changes,
    landings: db
      .prepare("DELETE FROM landing_receipts WHERE unit_key >= ? AND unit_key < ?")
      .run(lo, hi).changes,
  }));
}

// ─── Types ────────────────────────────────────────────────────────────

export type CandidateRef =
  | `thread:pi:${string}`
  | `task:${TaskKey}`
  | `delegate:${string}`
  | `wave:${string}`;
/** Lowercase SHA-256 content id. */
export type DecisionId = string;
/** A serialized HLC (src/hlc.ts), including its originating machine id. */
export type OpHlc = string;
export type Verdict = "keep" | "drop" | "defer";

export interface Disposition {
  ref: CandidateRef;
  verdict: Verdict;
  reason: string;
}

export interface EvidenceDigest {
  ref: CandidateRef;
  sha256: string;
}

export interface DecisionSet {
  id: DecisionId;
  goal: TaskKey;
  setId: string;
  parents: DecisionId[];
  candidates: CandidateRef[];
  dispositions: Disposition[];
  evidence: EvidenceDigest[];
  rationale: string;
  author: string;
  legacyNote: OpHlc | null;
}

/** What `mu decision record` reads on stdin. */
export interface DecisionInput {
  setId: string;
  parents: string[];
  candidates: string[];
  dispositions: { ref: string; verdict: string; reason: string }[];
  evidence: { ref: string; sha256: string }[];
  rationale: string;
  legacyNote: string | null;
}

export interface DecisionRead {
  /** `pending` is reserved: unanchored ancestry is a reconcilable `conflict` (R2-1). */
  state: "none" | "decided" | "pending" | "conflict";
  /** The decision, only when `decided`. */
  current: DecisionSet | null;
  /** Sorted: anchored heads ∪ unanchored tips. A write names exactly these. */
  heads: DecisionId[];
  /** The selected lane's live revisions (valid and unanchored), by first HLC then id. */
  revisions: DecisionSet[];
  /** First live put HLC above the task horizon, per revision in `revisions`. */
  hlcById: Record<DecisionId, OpHlc>;
  /** Heads whose parents are missing or below the horizon (sorted). */
  unanchored: DecisionId[];
  /** Revisions with an incompatible link, or descending from one (sorted). */
  invalid: DecisionId[];
  /** Live revisions of the set in other roster lanes (audit only). */
  foreign: DecisionSet[];
}

// ─── Canonicalization and validation ──────────────────────────────────

/** One candidate ref in canonical form, or a TypedRecordInputError. Only the
 *  UUID of `thread:pi:<uuid>[@entryId]` is case-folded; entry ids keep case. */
export function canonicalCandidateRef(raw: unknown): CandidateRef {
  if (typeof raw !== "string") return fail(`candidate ref ${JSON.stringify(raw)} is not a string`);
  if (raw.startsWith("thread:pi:")) {
    const rest = raw.slice("thread:pi:".length);
    const at = rest.indexOf("@");
    const uuid = at === -1 ? rest : rest.slice(0, at);
    if (!UUID_RE.test(uuid)) fail(`thread ref ${JSON.stringify(raw)} must name a pi session uuid`);
    if (at === -1) return `thread:pi:${uuid.toLowerCase()}`;
    const entry = rest.slice(at + 1);
    const p = opaqueProblem(`entry id of ${JSON.stringify(raw)}`, entry);
    if (p !== undefined) fail(p);
    return `thread:pi:${uuid.toLowerCase()}@${entry}`;
  }
  if (raw.startsWith("task:")) {
    const key = raw.slice("task:".length);
    parseScopeKey(`task ref ${JSON.stringify(raw)}`, key);
    return `task:${key as TaskKey}`;
  }
  for (const prefix of ["delegate:", "wave:"] as const) {
    if (!raw.startsWith(prefix)) continue;
    const p = opaqueProblem(
      `${prefix.slice(0, -1)} ref ${JSON.stringify(raw)}`,
      raw.slice(prefix.length),
    );
    if (p !== undefined) fail(p);
    return raw as CandidateRef;
  }
  return fail(
    `candidate ref ${JSON.stringify(raw)} must start with thread:pi:, task:, delegate: or wave:`,
  );
}

const byRef = <T extends { ref: string }>(a: T, b: T): number =>
  a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;
const ascending = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A sorted, duplicate-free canonical roster (or a TypedRecordInputError). */
export function canonicalRoster(raw: readonly unknown[]): CandidateRef[] {
  if (raw.length === 0) fail("the candidate roster is empty");
  if (raw.length > MAX_CANDIDATES) fail(`the roster has more than ${MAX_CANDIDATES} candidates`);
  const refs = raw.map(canonicalCandidateRef).sort(ascending);
  for (let i = 1; i < refs.length; i++)
    if (refs[i] === refs[i - 1])
      fail(`candidate ${refs[i]} appears twice (after canonicalization)`);
  return refs;
}

type DecisionBody = Omit<DecisionSet, "id" | "goal">;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const INPUT_KEYS = [
  "setId",
  "parents",
  "candidates",
  "dispositions",
  "evidence",
  "rationale",
  "legacyNote",
] as const;

/** Validate and canonicalize a decision body. `input` is untrusted JSON. */
export function canonicalDecisionBody(input: unknown, author: string): DecisionBody {
  if (!isRecord(input)) return fail("decision input must be a JSON object");
  for (const k of Object.keys(input))
    if (!(INPUT_KEYS as readonly string[]).includes(k)) fail(`unknown decision field ${k}`);
  for (const k of INPUT_KEYS) if (!(k in input)) fail(`decision field ${k} is required`);
  const setProblem = opaqueProblem("setId", input.setId);
  if (setProblem !== undefined) fail(setProblem);
  const authorProblem = opaqueProblem("author", author);
  if (authorProblem !== undefined) fail(authorProblem);
  const { parents, candidates, dispositions, evidence, rationale, legacyNote } = input;
  if (!Array.isArray(parents) || !Array.isArray(candidates))
    fail("parents and candidates are arrays");
  if (!Array.isArray(dispositions) || !Array.isArray(evidence))
    fail("dispositions and evidence are arrays");
  const roster = canonicalRoster(candidates as unknown[]);
  const inRoster = new Set<string>(roster);

  const ps = (parents as unknown[]).map((p) =>
    typeof p === "string" && SHA256_RE.test(p)
      ? p
      : fail(`parent ${JSON.stringify(p)} is not a decision id`),
  );
  ps.sort(ascending);
  for (let i = 1; i < ps.length; i++)
    if (ps[i] === ps[i - 1]) fail(`parent ${ps[i]} appears twice`);

  const disp = (dispositions as unknown[]).map((d): Disposition => {
    if (!isRecord(d)) return fail("a disposition is an object {ref, verdict, reason}");
    const ref = canonicalCandidateRef(d.ref);
    if (d.verdict !== "keep" && d.verdict !== "drop" && d.verdict !== "defer")
      fail(`disposition of ${ref}: verdict must be keep, drop or defer`);
    if (typeof d.reason !== "string") fail(`disposition of ${ref}: reason must be a string`);
    return { ref, verdict: d.verdict as Verdict, reason: d.reason as string };
  });
  disp.sort(byRef);
  const seen = new Set<string>();
  for (const d of disp) {
    if (!inRoster.has(d.ref)) fail(`disposition names ${d.ref}, which is not a candidate`);
    if (seen.has(d.ref)) fail(`candidate ${d.ref} has two dispositions`);
    seen.add(d.ref);
  }
  for (const r of roster) if (!seen.has(r)) fail(`candidate ${r} has no disposition`);

  const ev = (evidence as unknown[]).map((e): EvidenceDigest => {
    if (!isRecord(e)) return fail("an evidence entry is an object {ref, sha256}");
    const ref = canonicalCandidateRef(e.ref);
    const sha = typeof e.sha256 === "string" ? e.sha256.toLowerCase() : "";
    if (!SHA256_RE.test(sha)) fail(`evidence of ${ref}: sha256 must be 64 hex digits`);
    return { ref, sha256: sha };
  });
  ev.sort(byRef);
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i] as EvidenceDigest;
    if (!inRoster.has(e.ref)) fail(`evidence names ${e.ref}, which is not a candidate`);
    if (i > 0 && ev[i - 1]?.ref === e.ref) fail(`candidate ${e.ref} has two evidence digests`);
  }

  if (typeof rationale !== "string" || rationale.trim() === "") fail("rationale must not be blank");
  let legacy: string | null = null;
  if (legacyNote !== null) {
    if (typeof legacyNote !== "string") return fail("legacyNote is an HLC or null");
    try {
      parseHlc(legacyNote);
    } catch {
      fail(`legacyNote ${JSON.stringify(legacyNote)} is not an HLC`);
    }
    legacy = legacyNote;
  }
  const body: DecisionBody = {
    setId: input.setId as string,
    parents: ps,
    candidates: roster,
    dispositions: disp,
    evidence: ev,
    rationale: rationale as string,
    author,
    legacyNote: legacy,
  };
  if (Buffer.byteLength(canonicalJson(body), "utf8") > MAX_RECORD_BYTES)
    fail(`the canonical decision record is larger than ${MAX_RECORD_BYTES} bytes`);
  return body;
}

/**
 * Why a stored decision body (the wire body: the record minus id and goal) is
 * not one the writer would produce, or undefined. The one shape check for
 * local writes, ingest and rebuild (src/apply.ts typedRecordOf); it needs no
 * live goal and no parents.
 */
export function decisionBodyProblem(body: unknown): string | undefined {
  if (!isRecord(body)) return "body is not a JSON object";
  const { author, ...input } = body;
  if (typeof author !== "string") return "author must be a string";
  try {
    const canonical = canonicalDecisionBody(input, author);
    if (canonicalJson(canonical) !== canonicalJson(body)) return "body is not in canonical form";
  } catch (err) {
    if (err instanceof TypedRecordInputError) return err.message;
    throw err;
  }
  return undefined;
}

/** A stored body back to a DecisionSet, or null when it is malformed or its
 *  id does not match its content (never a head; listed as invalid). */
function storedDecision(goal: TaskKey, id: string, bodyJson: string): DecisionSet | null {
  try {
    const raw: unknown = JSON.parse(bodyJson);
    if (!isRecord(raw)) return null;
    const { author, ...input } = raw;
    const body = canonicalDecisionBody(input, String(author));
    if (typedRecordId("decision", goal, body) !== id) return null;
    return { id, goal, ...body };
  } catch {
    return null;
  }
}

// ─── Read ─────────────────────────────────────────────────────────────

interface Occurrence {
  id: string;
  hlc: string;
  body_json: string;
}

/** Every live revision of `goal`, first occurrence per id, by setId. */
function liveRevisions(
  db: Db,
  goal: TaskKey,
): { bySet: Map<string, DecisionSet[]>; hlcById: Map<string, string>; malformed: string[] } {
  assertTypedTable(db, "decision_sets");
  requireLiveTask(db, goal);
  const horizon = taskHorizon(db, goal);
  const rows = db
    .prepare(
      `SELECT decision_id AS id, hlc, body_json FROM decision_sets
        WHERE goal_key = ? ORDER BY hlc, decision_id`,
    )
    .all(goal) as Occurrence[];
  const bySet = new Map<string, DecisionSet[]>();
  const hlcById = new Map<string, string>();
  const malformed: string[] = [];
  // Occurrences are filtered by the horizon BEFORE ids are deduplicated.
  for (const r of rows) {
    if (!above(r.hlc, horizon) || hlcById.has(r.id)) continue;
    hlcById.set(r.id, r.hlc);
    const rec = storedDecision(goal, r.id, r.body_json);
    if (rec === null) {
      malformed.push(r.id);
      continue;
    }
    const list = bySet.get(rec.setId);
    if (list) list.push(rec);
    else bySet.set(rec.setId, [rec]);
  }
  return { bySet, hlcById, malformed };
}

const rosterKey = (candidates: readonly string[]): string => canonicalJson(candidates);

interface LaneEval {
  heads: string[];
  anchoredHeads: string[];
  unanchored: string[];
  invalid: string[];
  members: DecisionSet[];
}

/** The DAG of one roster lane. `elsewhere` holds every other live id of the
 *  goal (other sets, other lanes, malformed): naming one is incompatible. */
function evaluateLane(lane: readonly DecisionSet[], elsewhere: ReadonlySet<string>): LaneEval {
  const byId = new Map(lane.map((r) => [r.id, r]));
  const invalid = new Set<string>();
  for (const r of lane)
    if (r.parents.some((p) => p === r.id || elsewhere.has(p))) invalid.add(r.id);
  // Descendants of an invalid revision are invalid (fixed point; the DAG is small).
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of lane) {
      if (invalid.has(r.id)) continue;
      if (r.parents.some((p) => invalid.has(p))) {
        invalid.add(r.id);
        grew = true;
      }
    }
  }
  const valid = lane.filter((r) => !invalid.has(r.id));
  // Anchored: every parent present and valid in this lane (R2-1: not transitive,
  // so a reconciliation naming an unanchored tip anchors itself).
  const anchored = new Set(
    valid.filter((r) => r.parents.every((p) => byId.has(p))).map((r) => r.id),
  );
  const dominated = new Set<string>();
  for (const r of valid) if (anchored.has(r.id)) for (const p of r.parents) dominated.add(p);
  const anchoredHeads = valid
    .filter((r) => anchored.has(r.id) && !dominated.has(r.id))
    .map((r) => r.id)
    .sort(ascending);
  const unanchored = valid
    .filter((r) => !anchored.has(r.id) && !dominated.has(r.id))
    .map((r) => r.id)
    .sort(ascending);
  return {
    heads: [...anchoredHeads, ...unanchored].sort(ascending),
    anchoredHeads,
    unanchored,
    invalid: [...invalid].sort(ascending),
    members: valid,
  };
}

export interface ReadDecisionOptions {
  /** The caller's canonical roster (mural: the LAUNCH slots). Selects one lane. */
  expectedCandidates?: readonly string[];
}

/** The live decision state of `(goal, setId)`; see the module comment. */
export function readDecisionSet(
  db: Db,
  goal: TaskKey,
  setId: string,
  opts: ReadDecisionOptions = {},
): DecisionRead {
  const { bySet, hlcById, malformed } = liveRevisions(db, goal);
  const inSet = bySet.get(setId) ?? [];
  const lanes = new Map<string, DecisionSet[]>();
  for (const r of inSet) {
    const k = rosterKey(r.candidates);
    const list = lanes.get(k);
    if (list) list.push(r);
    else lanes.set(k, [r]);
  }
  const allIds = new Set(hlcById.keys());
  const order = (a: DecisionSet, b: DecisionSet): number =>
    compareHlc(hlcById.get(a.id) ?? "", hlcById.get(b.id) ?? "") || ascending(a.id, b.id);
  const evalOf = (lane: readonly DecisionSet[]): LaneEval => {
    const own = new Set(lane.map((r) => r.id));
    return evaluateLane(lane, new Set([...allIds].filter((id) => !own.has(id))));
  };

  let selected: DecisionSet[];
  let foreign: DecisionSet[];
  let ev: LaneEval;
  if (opts.expectedCandidates !== undefined) {
    const k = rosterKey(canonicalRoster(opts.expectedCandidates));
    selected = lanes.get(k) ?? [];
    foreign = inSet.filter((r) => rosterKey(r.candidates) !== k);
    ev = evalOf(selected);
  } else if (lanes.size <= 1) {
    selected = inSet;
    foreign = [];
    ev = evalOf(selected);
  } else {
    // Several roster lanes and no roster to choose: a conflict, never a winner.
    const evs = [...lanes.values()].map(evalOf);
    const flat = <K extends keyof LaneEval>(key: K) =>
      evs.flatMap((e) => e[key] as string[]).sort(ascending);
    selected = inSet;
    foreign = [];
    ev = {
      heads: flat("heads"),
      anchoredHeads: flat("anchoredHeads"),
      unanchored: flat("unanchored"),
      invalid: flat("invalid"),
      members: evs.flatMap((e) => e.members),
    };
  }
  const revisions = [...ev.members].sort(order);
  const hlcs: Record<string, string> = {};
  for (const r of revisions) hlcs[r.id] = hlcById.get(r.id) ?? "";
  const multiLane = opts.expectedCandidates === undefined && lanes.size > 1;
  let state: DecisionRead["state"];
  let current: DecisionSet | null = null;
  if (ev.heads.length === 0) state = "none";
  else if (!multiLane && ev.heads.length === 1 && ev.unanchored.length === 0) {
    state = "decided";
    current = revisions.find((r) => r.id === ev.heads[0]) ?? null;
  } else state = "conflict";
  return {
    state,
    current,
    heads: ev.heads,
    revisions,
    hlcById: hlcs,
    unanchored: ev.unanchored,
    invalid: [...ev.invalid, ...malformed].sort(ascending),
    foreign: foreign.sort(order),
  };
}

export interface DecisionSetSummary {
  setId: string;
  state: DecisionRead["state"];
  heads: DecisionId[];
  revisions: number;
}

/** Every set of `goal` with at least one live revision, by setId (unfiltered reads). */
export function listDecisionSets(db: Db, goal: TaskKey): DecisionSetSummary[] {
  const { bySet } = liveRevisions(db, goal);
  return [...bySet.keys()].sort(ascending).map((setId) => {
    const r = readDecisionSet(db, goal, setId);
    return { setId, state: r.state, heads: r.heads, revisions: r.revisions.length };
  });
}

// ─── Write ────────────────────────────────────────────────────────────

export interface RecordDecisionOptions {
  goal: TaskKey;
  /** Untrusted JSON: exactly the DecisionInput fields. */
  input: unknown;
  author: string;
  actionContext?: ActionContext | null;
}

export interface RecordDecisionResult {
  record: DecisionSet;
  /** The identical live record already existed; nothing was written. */
  replayed: boolean;
  /** Its put occurrence (the existing one when replayed). */
  hlc: OpHlc;
}

/**
 * Record one revision. Under one immediate transaction: an identical live
 * record is a replay (checked BEFORE the head CAS); otherwise `parents` must
 * equal the complete head set of the input's roster lane (`[]` for a root,
 * all heads for a merge or an R2-1 reconciliation), or
 * DecisionHeadsConflictError. The writer reserves the HLC (`nextHlc`) and
 * inserts at once; the capture trigger emits the put at that HLC.
 */
export function recordDecisionSet(db: Db, opts: RecordDecisionOptions): RecordDecisionResult {
  parseScopeKey("goal", opts.goal);
  const body = canonicalDecisionBody(opts.input, opts.author);
  const id = typedRecordId("decision", opts.goal, body);
  const record: DecisionSet = { id, goal: opts.goal, ...body };
  return withOpContext(
    db,
    {
      intent: "decision.record",
      actor: opts.author,
      group: "new",
      ...(opts.actionContext !== undefined ? { actionContext: opts.actionContext } : {}),
    },
    () => {
      const read = readDecisionSet(db, opts.goal, body.setId, {
        expectedCandidates: body.candidates,
      });
      const existing = read.hlcById[id];
      if (existing !== undefined) return { record, replayed: true, hlc: existing };
      const same =
        body.parents.length === read.heads.length &&
        body.parents.every((p, i) => p === read.heads[i]);
      if (!same)
        throw new DecisionHeadsConflictError(opts.goal, body.setId, body.parents, read.heads);
      const hlc = nextHlc(db);
      db.prepare(
        "INSERT INTO decision_sets (goal_key, decision_id, hlc, body_json) VALUES (?, ?, ?, ?)",
      ).run(opts.goal, id, hlc, canonicalJson(body));
      return { record, replayed: false, hlc };
    },
  );
}

// ─── Capabilities ─────────────────────────────────────────────────────

export interface RecordCapabilities {
  schema: number | null;
  capture: number | null;
  typedRecords: boolean;
}

/** What this DB supports, read without writing (a read-only handle is fine). */
export function readRecordCapabilities(db: Db): RecordCapabilities {
  const has = (name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    undefined;
  if (!has("schema_version")) return { schema: null, capture: null, typedRecords: false };
  const row = db.prepare("SELECT * FROM schema_version WHERE id = 1").get() as
    | { version: number; capture_version?: number }
    | undefined;
  const schema = row?.version ?? null;
  const capture = row?.capture_version ?? null;
  const typedRecords =
    schema !== null &&
    schema >= 15 &&
    capture !== null &&
    capture >= 10 &&
    has("decision_sets") &&
    has("landing_receipts");
  return { schema, capture, typedRecords };
}
