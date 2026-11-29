// mu — the log surface over the **ops log**: appendLog / listLogs / latestSeq /
// emitEvent / lastClaimActor / lastClaimEventAt.
//
// `ops` is the single append-only record of every change (VISION.md § 2b); a
// log row is an op, read through the column mapping below:
//   kind       -> ops.entity     ('message' | 'event' | ...)
//   source     -> ops.actor
//   workstream -> ops.key        (natural key; '' = machine-wide)
//   payload    -> ops.payload
//   seq        -> ops.seq        (AUTOINCREMENT cursor)
//
// `ops.hlc` is minted by `nextHlc` (src/hlc.ts). `group_id` is a fresh uuid per
// entry, not the ambient **op context** group: these are hand-written log
// lines and event breadcrumbs, each its own user-visible action. Rows written
// through the capture triggers get the ambient group.

import { randomUUID } from "node:crypto";
import { type ActionContext, parseActionContext } from "./action-context.js";
import { type Db, SYNCED_ENTITIES } from "./db.js";
import { nextHlc } from "./hlc.js";
import { parseOpKey } from "./log-render.js";
import { say } from "./messages.js";
import {
  type ActorRole,
  resolveActorIdentitySync,
  resolveActorRole,
  resolveProvenance,
} from "./provenance.js";
import { singleLinePayload } from "./segment-line.js";

export type LogKind = "message" | "event" | "broadcast" | string;

export interface LogRow {
  /** Monotonic AUTOINCREMENT id. Use as the cursor for `--since`. */
  seq: number;
  /** `ops.key` verbatim: the natural key ('' = machine-wide, 'ws/task', 'ws/task#12', ...). */
  key: string;
  /** Real workstream name (the key's part before the first '/'), or `null` for machine-wide. */
  workstreamName: string | null;
  /** Free TEXT: agent name, "system", "user", or anything a caller picks.
   *  Captured ops that ran outside any actor context have no actor, and
   *  render as "system" rather than the string "null". */
  source: string;
  /** Structured intent ('task.close', 'agent.spawn', ...). Null only for
   *  operator-authored prose lines (`mu log "<text>"` / a `--kind` ledger),
   *  which name no state change. The formatter in src/log-render.ts
   *  renders from this — never from the payload text. */
  intent: string | null;
  /** Op group: every op of one operator action shares it. Surfaced so
   *  `mu log` can print it and `mu log --group <id>` can filter to it. */
  group: string;
  /** 'put' (semantic partial update) or 'del' (tombstone). The formatter
   *  needs it to tell "edge removed" from "row touched". */
  op: string;
  /** Free TEXT: "message" (default), "event" (auto state changes),
   *  "broadcast" (explicit cross-agent), or any caller-defined value. */
  kind: LogKind;
  /** Free utf-8 string. May be JSON if the kind suggests structure. */
  payload: string;
  /** Harness session behind the op (`pi:<id>`), or null when none was known. */
  actorSession: string | null;
  /** Assistant turn (`<entry id>[:<toolCallId>]`) that ran the verb, or null. */
  actorAnchor: string | null;
  /** Capacity the session acted in ('orchestrator' | 'worker' | 'delegate'), or null when
   *  unknown or the DB predates the column (src/provenance.ts resolveActorRole). */
  actorRole: ActorRole | null;
  /** The declared **action context** the op was written under (src/action-context.ts), or
   *  null: none declared, a legacy source that predates the column, or an older DB. */
  actionContext: ActionContext | null;
  /** `ops.hlc`: the op's cross-machine identity and order (with `machineId`). */
  hlc: string;
  /** `ops.machine_id`: the peer that wrote the op. */
  machineId: string;
  /** ISO 8601 timestamp set at insert time. */
  createdAt: string;
}

interface RawLogRow {
  seq: number;
  /** `ops.key` verbatim (the natural key). '' means machine-wide. */
  workstream: string | null;
  /** `ops.actor`, which IS nullable: a captured op outside any actor
   *  context has none. Normalised in `rowFromDb`. */
  source: string | null;
  intent: string | null;
  group_id: string;
  op: string;
  kind: string;
  payload: string;
  actor_session: string | null;
  actor_anchor: string | null;
  actor_role: ActorRole | null;
  action_context: string | null;
  hlc: string;
  machine_id: string;
  created_at: string;
}

/** SELECT clause mapping op columns back onto the log row shape.
 *  `ops.key` already holds the operator-facing workstream name (the
 *  natural key), so there is no join to do; '' means machine-wide and
 *  is normalised back to NULL in `rowFromDb`. */
const SELECT_LOG_COLS_BASE = `
  l.seq AS seq,
  l.key AS workstream,
  l.actor AS source,
  l.intent AS intent,
  l.group_id AS group_id,
  l.op AS op,
  l.entity AS kind,
  l.payload AS payload,
  l.hlc AS hlc,
  l.machine_id AS machine_id,
  l.created_at AS created_at`;

/** The additive provenance and action-context columns; a DB predating one reads it as NULL. */
const PROV_COLS = ["actor_session", "actor_anchor", "actor_role", "action_context"] as const;

// Read-only handles opened against a DB that has not run an additive
// provenance ALTER TABLE yet must still read logs cleanly.
const opsColsCache = new WeakMap<Db, Set<string>>();
function opsColumns(db: Db): Set<string> {
  let cols = opsColsCache.get(db);
  if (cols === undefined) {
    const rows = db.prepare("PRAGMA table_info(ops)").all() as { name: string }[];
    cols = new Set(rows.map((c) => c.name));
    opsColsCache.set(db, cols);
  }
  return cols;
}
function selectLogCols(db: Db): string {
  const cols = opsColumns(db);
  const prov = PROV_COLS.map((c) => (cols.has(c) ? `l.${c} AS ${c}` : `NULL AS ${c}`));
  return `${SELECT_LOG_COLS_BASE}, ${prov.join(", ")}`;
}

const LOG_FROM_JOIN = "FROM ops l";

// `mu log` reads EVERY op, no entity filter: docs/VOCABULARY.md § log entry
// defines it as a rendered op, not a distinct table. A peer's synced ops
// appear too, which machine-local prose events could not do. src/log-render.ts
// renders each row from `intent`; captured payloads stay raw JSON.
//
// `latestSeq` deliberately shares this same "no filter" shape. When the
// two disagreed, `mu log --tail` started its cursor past rows the
// non-tail view had shown and silently skipped them.

/** Scope a log query to one workstream.
 *
 *  `ops.key` is the NATURAL key, so it is the bare workstream name for
 *  workstream-scoped rows ('demo') and a qualified ref for everything
 *  inside it ('demo/t1', 'demo/t1#1', 'demo/t2->demo/t1'). Matching
 *  only `key = 'demo'` would therefore hide every task, note, and edge
 *  op in the workstream — which is most of them. Exact-or-prefix is the
 *  smallest predicate that reads "belongs to this workstream". */
export function workstreamScopeSql(column = "l.key"): string {
  return `(${column} = ? OR ${column} LIKE ? ESCAPE '\\')`;
}

/** Bind params for `workstreamScopeSql`. The LIKE pattern escapes the
 *  operator-supplied name so a workstream containing '%' or '_' cannot
 *  widen the match. */
export function workstreamScopeParams(workstream: string): [string, string] {
  const escaped = workstream.replace(/[\\%_]/g, (c) => `\\${c}`);
  return [workstream, `${escaped}/%`];
}

/** Every distinct `ops.entity`, read by skip-scanning idx_ops_entity_key
 *  (one seek per entity, ~a dozen). `entity IN (…) AND key …` lets SQLite
 *  seek (entity, key) without knowing the entity: the only index on key
 *  leads with entity, and a bare `key` predicate scans all of ops. */
export const OPS_ENTITIES_SQL = `WITH RECURSIVE e(entity) AS (
    SELECT MIN(entity) FROM ops
    UNION ALL
    SELECT (SELECT MIN(entity) FROM ops WHERE entity > e.entity) FROM e WHERE e.entity IS NOT NULL
  ) SELECT entity FROM e WHERE entity IS NOT NULL`;

/** Index-seekable superset of `workstreamScopeSql`: keys from '<ws>' up
 *  to (not including) '<ws>0', '0' being the byte after '/'. AND it with
 *  the exact-or-LIKE scope, never use it alone. */
const INDEXED_SCOPE_SQL = `l.entity IN (${OPS_ENTITIES_SQL}) AND l.key >= ? AND l.key < ?`;

/** Above this many ops a workstream is "busy": its newest rows are
 *  near the end of ops, so walking seq backwards finds them fast, while
 *  the index seek would read and sort every one of its ops. Below it the
 *  seek wins, and a quiet or unknown workstream no longer scans all of
 *  ops looking for rows that are not there (f_ops_key_scan). */
const SMALL_SCOPE_OPS = 2000;

/** Extra predicate + params that make a workstream-scoped ops read an
 *  index seek, or null when the workstream is busy and the seq walk is
 *  already cheap. The predicate only narrows to rows the scope already
 *  matches, so the row set is unchanged. */
function indexedScope(db: Db, workstream: string): { sql: string; params: string[] } | null {
  const params = [workstream, `${workstream}0`];
  const { n } = db
    .prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ops l WHERE ${INDEXED_SCOPE_SQL} LIMIT ?)`)
    .get(...params, SMALL_SCOPE_OPS) as { n: number };
  return n < SMALL_SCOPE_OPS ? { sql: INDEXED_SCOPE_SQL, params } : null;
}

/** `workstreamScopeSql` (column `l.key`) plus, for a small workstream,
 *  the indexed bound. Same row set, fewer rows visited. */
export function scopeFor(db: Db, workstream: string): { sql: string; params: string[] } {
  const scope = { sql: workstreamScopeSql(), params: workstreamScopeParams(workstream) };
  const indexed = indexedScope(db, workstream);
  if (indexed === null) return scope;
  return {
    sql: `${scope.sql} AND ${indexed.sql}`,
    params: [...scope.params, ...indexed.params],
  };
}

/** `workstreamScopeSql` limited to the newest SMALL_SCOPE_OPS ops: a
 *  bounded seq-range read, enough for an active workstream's latest
 *  rows. Callers that find too few fall back to `scopeFor`. */
function recentScope(workstream: string): { sql: string; params: unknown[] } {
  return {
    sql: `${workstreamScopeSql()} AND l.seq > (SELECT COALESCE(MAX(seq), 0) FROM ops) - ?`,
    params: [...workstreamScopeParams(workstream), SMALL_SCOPE_OPS],
  };
}

/**
 * Hide parent-row TOUCH ops from the log surface.
 *
 * Adding a note or an edge bumps its task's `updated_at` so
 * `--sort recency` works. That UPDATE fires the tasks capture trigger,
 * producing a second op in the same group whose payload is ONLY
 * `updated_at` — no new information, and it renders as a duplicate of
 * the note/edge line the operator actually cares about. A `task note`
 * therefore appeared twice in `mu log`.
 *
 * These rows stay in `ops` (they are real state changes, and per-field
 * merge needs them); they are just not LOG LINES. The predicate is
 * shared by `listLogs` and `latestSeq` — those two MUST return the same
 * row set, or `--tail` starts its cursor past rows the non-tail view
 * already showed (hit in R4 and again in R7).
 *
 * `json_extract` is not used: SQLite's JSON1 is compiled in by default
 * for better-sqlite3, but a plain LENGTH test needs no extension and is
 * cheaper. A payload with only `updated_at` is always short.
 */
const TOUCH_OP_FILTER = `NOT (
  l.intent IS NOT NULL
  AND l.op = 'put'
  AND l.payload LIKE '{"updated_at":%'
  AND LENGTH(l.payload) < 45
)`;

/** Sentinel stored in `ops.key` for machine-wide entries (ops.key is
 *  NOT NULL). Exported so the few call sites that query `ops` directly
 *  agree with this module. */
export const MACHINE_WIDE_KEY = "";

// ─── group-id prefix resolution ───────────────────────────────────
//
// Group ids are uuids, which nobody types. `mu log` prints 8-char
// prefixes, so `mu log --group` accepts them. An unmatched prefix is an
// error, not zero rows: "no entries" reads as "this group did nothing".
// Same affordance git gives for abbreviated shas, and the same shape as
// `src/tasks/id.ts`'s resolve-or-raise helpers.

/** Raised when a group-id prefix matches more than one group.
 *  Astronomically unlikely with uuids, but silently picking one of two
 *  candidate groups is not an acceptable failure mode. */
export class GroupIdAmbiguousError extends Error {
  constructor(
    readonly prefix: string,
    readonly candidates: readonly string[],
  ) {
    super(
      say(
        "log.group_ambiguous",
        prefix,
        candidates.length,
        candidates.slice(0, 4).map((c) => c.slice(0, 12)),
        candidates.length > 4,
      ),
    );
    this.name = "GroupIdAmbiguousError";
  }
}

/** Raised when a group-id prefix matches no group. Exit 3. */
export class GroupNotFoundError extends Error {
  constructor(readonly prefix: string) {
    super(say("log.group_not_found", prefix));
    this.name = "GroupNotFoundError";
  }
}

/**
 * Resolve a possibly-abbreviated group id to the full one.
 *
 * Returns null when nothing matches, so callers choose their own
 * not-found error (`mu log` raises `GroupNotFoundError`). Throws `GroupIdAmbiguousError` when a
 * prefix matches several groups — that is a genuine conflict the
 * operator must resolve, not something to guess at.
 *
 * An EXACT match always wins over prefix matching, so a full uuid can
 * never be shadowed by a longer id that happens to start with it.
 */
export function groupIdFromPrefix(db: Db, prefix: string): string | null {
  if (prefix === "") return null;
  const rows = db
    .prepare(
      // The range lets idx_ops_group seek; LIKE alone scanned it all.
      // char(0x10FFFF) sorts after any continuation of the prefix.
      `SELECT DISTINCT group_id AS groupId FROM ops
        WHERE group_id = @exact
           OR (group_id >= @exact AND group_id < @exact || char(1114111)
               AND group_id LIKE @prefix || '%' ESCAPE '\\')`,
    )
    .all({ exact: prefix, prefix: prefix.replace(/[\\%_]/g, (c) => `\\${c}`) }) as {
    groupId: string;
  }[];
  const exact = rows.find((r) => r.groupId === prefix);
  if (exact !== undefined) return exact.groupId;
  const first = rows[0];
  if (rows.length === 1 && first !== undefined) return first.groupId;
  if (rows.length === 0) return null;
  throw new GroupIdAmbiguousError(
    prefix,
    rows.map((r) => r.groupId),
  );
}

/** This machine's identity — the peer id every op is stamped with. */
function machineId(db: Db): string {
  const row = db.prepare("SELECT machine_id FROM machine_identity WHERE id = 1").get() as
    | { machine_id: string }
    | undefined;
  return row?.machine_id ?? "unknown";
}

function rowFromDb(row: RawLogRow): LogRow {
  return {
    seq: row.seq,
    key: row.workstream ?? MACHINE_WIDE_KEY,
    workstreamName: parseOpKey(row.workstream).workstream ?? null,
    source: row.source ?? "system",
    intent: row.intent,
    group: row.group_id,
    op: row.op,
    kind: row.kind,
    payload: row.payload,
    actorSession: row.actor_session,
    actorAnchor: row.actor_anchor,
    actorRole: row.actor_role,
    actionContext: parseActionContext(row.action_context),
    hlc: row.hlc,
    machineId: row.machine_id,
    createdAt: row.created_at,
  };
}

export interface AppendLogOptions {
  /** Workstream this entry belongs to. `null` for machine-wide. */
  workstream: string | null;
  /** Who emitted this. Agent name, "system", "user", or arbitrary. */
  source: string;
  /** Defaults to "message". */
  kind?: LogKind;
  /** Free utf-8. Multi-line allowed. */
  payload: string;
  /** Structured intent. Set by `emitEvent` for the local-only changes
   *  no trigger can see. Stays null for operator-authored `mu log
   *  write` lines, which are prose by nature and have no state change
   *  to name. */
  intent?: string;
}

/** Kinds a log line may not use: the entities that sync AND project
 *  into a portable table. A log line's kind is stored as `ops.entity`,
 *  so `mu log "x" --kind task` wrote a prose op that sync, rebuild and
 *  apply then read as a real task op ("malformed task key"), wedging
 *  `mu rebuild` and every peer's ingest. 'message' syncs but projects
 *  nowhere, so it stays allowed (it is the default). */
const RESERVED_LOG_KINDS: ReadonlySet<string> = new Set(
  SYNCED_ENTITIES.filter((e) => e !== "message"),
);

/** Raised by `appendLog` for a kind in RESERVED_LOG_KINDS. Usage lane
 *  (exit 2): the operator picked a tag that names a projectable entity. */
export class LogKindReservedError extends Error {
  override readonly name = "LogKindReservedError";
  constructor(readonly kind: string) {
    super(say("log.kind_reserved", kind, [...RESERVED_LOG_KINDS]));
  }
}

/**
 * Append a log entry. Returns the inserted row (with assigned `seq`).
 * Constant-time. Safe to call from any state-changing verb, inside or
 * outside a transaction (it nests as a savepoint).
 *
 * The HLC mint and the INSERT share one BEGIN IMMEDIATE transaction so
 * ops commit in hlc order: flushSegment publishes `hlc > lastPublished`,
 * and an op minted earlier but committed after a later one was flushed
 * would never be published.
 *
 * A JSON payload with line breaks is stored minified. A segment line
 * holds one op on one physical line and passes valid JSON through
 * verbatim, and a raw CR/LF in JSON can only be insignificant
 * whitespace, so nothing is lost.
 */
export function appendLog(db: Db, opts: AppendLogOptions): LogRow {
  const kind = opts.kind ?? "message";
  if (RESERVED_LOG_KINDS.has(kind)) throw new LogKindReservedError(kind);
  const createdAt = new Date().toISOString();
  // `ops.key` is the NATURAL key, so the workstream NAME goes in
  // verbatim — no resolution, and the op stays readable after the
  // workstream is destroyed (which is the point of an ops log).
  const key = opts.workstream ?? MACHINE_WIDE_KEY;
  const group = randomUUID();
  const prov = resolveProvenance();
  const role = resolveActorRole(db, {
    intent: opts.intent ?? null,
    workstream: opts.workstream,
    actor: opts.source,
    actorSession: prov.actorSession,
  });
  const payload = singleLinePayload(opts.payload);
  const mid = machineId(db);
  let hlc = "";
  let actionContext: string | null = null;
  const run = () => {
    hlc = nextHlc(db);
    // Explicit JSON like a captured op: the enclosing scope's context, else 'null'.
    actionContext =
      (
        db.prepare("SELECT action_context FROM op_ctx WHERE id = 1").get() as
          | { action_context: string | null }
          | undefined
      )?.action_context ?? "null";
    return db
      .prepare(
        `INSERT INTO ops (hlc, machine_id, group_id, actor, intent, actor_session, actor_anchor, actor_role, action_context, entity, key, op, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'put', ?, ?)`,
      )
      .run(
        hlc,
        mid,
        group,
        opts.source,
        opts.intent ?? null,
        prov.actorSession,
        prov.actorAnchor,
        role,
        actionContext,
        kind,
        key,
        payload,
        createdAt,
      );
  };
  // Inside a caller's transaction the row commits with it (an abandon's loss record).
  const result = db.inTransaction ? run() : db.transaction(run).immediate();
  return {
    seq: Number(result.lastInsertRowid),
    key,
    workstreamName: parseOpKey(key).workstream ?? null,
    source: opts.source,
    intent: opts.intent ?? null,
    group,
    op: "put",
    kind,
    payload,
    actorSession: prov.actorSession,
    actorAnchor: prov.actorAnchor,
    actorRole: role,
    actionContext: parseActionContext(actionContext),
    hlc,
    machineId: mid,
    createdAt,
  };
}

/** One (session, workstream, role) a recorded op names; see `listSessionRoles`. */
export interface SessionRole {
  /** `ops.actor_session` (`pi:<id>`). */
  actorSession: string;
  /** The op key's workstream, or null for a machine-wide op. */
  workstream: string | null;
  role: ActorRole;
  /** Newest op seq behind this triple: the cursor for an incremental `since`. */
  lastSeq: number;
}

/** A `SessionRole` that may name no role: what `includeUnrecorded` returns. */
export type SessionRoleOrUnrecorded = Omit<SessionRole, "role"> & {
  /** null: the session's ops in this workstream recorded no role. */
  role: ActorRole | null;
};

export interface ListSessionRolesOptions {
  /** Keep only ops with seq > since (a poller passes its last `lastSeq`). */
  since?: number;
  /** Also report sessions whose ops carry no `actor_role`, as `role: null`. */
  includeUnrecorded?: boolean;
}

/**
 * Which sessions acted in which capacity per workstream, from the ops
 * that recorded a role: one aggregate query that reads no payloads.
 * `since` keeps only ops with seq > since, so a poller passes its last
 * `lastSeq`. `includeUnrecorded` adds one `role: null` row per
 * (session, workstream) whose ops recorded no role. A DB predating
 * `ops.actor_role` (read-only, not yet upgraded) has no recorded role:
 * it returns [], or only `role: null` rows with `includeUnrecorded`.
 */
export function listSessionRoles(
  db: Db,
  opts: ListSessionRolesOptions & { includeUnrecorded: true },
): SessionRoleOrUnrecorded[];
export function listSessionRoles(
  db: Db,
  opts?: ListSessionRolesOptions & { includeUnrecorded?: false },
): SessionRole[];
// A non-literal `boolean` may be true: it gets the wide row type.
export function listSessionRoles(db: Db, opts?: ListSessionRolesOptions): SessionRoleOrUnrecorded[];
export function listSessionRoles(
  db: Db,
  opts: ListSessionRolesOptions = {},
): SessionRoleOrUnrecorded[] {
  const cols = opsColumns(db);
  const hasRole = cols.has("actor_role");
  if (!cols.has("actor_session")) return [];
  if (!hasRole && !opts.includeUnrecorded) return [];
  const role = hasRole ? "actor_role" : "NULL";
  const roleFilter = opts.includeUnrecorded ? "" : "actor_role IS NOT NULL AND ";
  // The workstream is the key's part before the first '/' (every natural
  // key starts '<ws>' or '<ws>/'; '' is machine-wide). See parseOpKey.
  return db
    .prepare(
      `SELECT actor_session AS actorSession,
              NULLIF(CASE WHEN instr(key, '/') > 0 THEN substr(key, 1, instr(key, '/') - 1) ELSE key END, '') AS workstream,
              ${role} AS role, MAX(seq) AS lastSeq
         FROM ops
        WHERE ${roleFilter}actor_session IS NOT NULL AND seq > ?
        GROUP BY 1, 2, 3
        ORDER BY lastSeq`,
    )
    .all(opts.since ?? 0) as SessionRoleOrUnrecorded[];
}

export interface ListLogsOptions {
  /** Filter by workstream. `undefined` = every workstream + machine-wide.
   *  `null` = ONLY machine-wide entries. */
  workstream?: string | null;
  /** Strictly > this seq. Use to resume a tail. */
  since?: number;
  /** At most this seq (with `since`: the exact range `since+1..upTo`). */
  upTo?: number;
  /** Cap the result. With `since`, returns the FIRST N matching (oldest
   *  first). Without `since`, returns the LAST N (most recent),
   *  re-sorted oldest-first. */
  limit?: number;
  source?: string;
  /** Filter by `ops.entity` (`kind` on a log row). */
  kind?: string;
  /** Filter by structured `ops.intent`, e.g. 'task.close'. */
  intent?: string;
  /** Filter to one op group (`ops.group_id`). */
  group?: string;
}

/**
 * List log entries. Always returns oldest-first. Use `since` for
 * cursor-based reads (the canonical tail pattern); use `limit` alone
 * for "show me the most recent N" reads.
 */
export function listLogs(db: Db, opts: ListLogsOptions = {}): LogRow[] {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (opts.workstream === null) {
    conditions.push("l.key = ?");
    params.push(MACHINE_WIDE_KEY);
  }
  if (opts.since !== undefined) {
    conditions.push("l.seq > ?");
    params.push(opts.since);
  }
  if (opts.upTo !== undefined) {
    conditions.push("l.seq <= ?");
    params.push(opts.upTo);
  }
  if (opts.source === "system") {
    // rowFromDb renders a NULL actor as "system", so the filter must
    // match what the listing shows.
    conditions.push("(l.actor = ? OR l.actor IS NULL)");
    params.push(opts.source);
  } else if (opts.source !== undefined) {
    conditions.push("l.actor = ?");
    params.push(opts.source);
  }
  if (opts.kind !== undefined) {
    conditions.push("l.entity = ?");
    params.push(opts.kind);
  }
  if (opts.intent !== undefined) {
    conditions.push("l.intent = ?");
    params.push(opts.intent);
  }
  if (opts.group !== undefined) {
    conditions.push("l.group_id = ?");
    params.push(opts.group);
  }
  // Same predicate as latestSeq — see TOUCH_OP_FILTER.
  conditions.push(TOUCH_OP_FILTER);
  const ws = opts.workstream ?? null;

  // Two query shapes:
  //   - When `since` is set, ascending order is what we want directly.
  //   - When `limit` is set without `since`, fetch the most-recent N
  //     (descending) then reverse so the caller still sees oldest-first.
  if (opts.limit !== undefined && opts.since === undefined) {
    const limit = opts.limit;
    const newest = (scope: { sql: string; params: unknown[] }) =>
      db
        .prepare(
          `SELECT ${selectLogCols(db)} ${LOG_FROM_JOIN} WHERE ${[scope.sql, ...conditions].join(" AND ")} ORDER BY l.seq DESC LIMIT ?`,
        )
        .all(...scope.params, ...params, limit) as RawLogRow[];
    // An active workstream fills the limit from the newest ops; try
    // that cheap seq range first and fall back to scopeFor only when the
    // workstream is quiet. The first `limit` rows by seq DESC are the
    // same either way.
    let rowsDesc = newest(ws === null ? { sql: "1", params: [] } : recentScope(ws));
    if (ws !== null && rowsDesc.length < limit) rowsDesc = newest(scopeFor(db, ws));
    return rowsDesc.reverse().map(rowFromDb);
  }

  if (ws !== null) {
    const scope = scopeFor(db, ws);
    conditions.unshift(scope.sql);
    params.unshift(...scope.params);
  }
  const where = `WHERE ${conditions.join(" AND ")}`;

  let sql = `SELECT ${selectLogCols(db)} ${LOG_FROM_JOIN} ${where} ORDER BY l.seq ASC`;
  if (opts.limit !== undefined) {
    sql += " LIMIT ?";
    params.push(opts.limit);
  }
  const rows = db.prepare(sql).all(...params) as RawLogRow[];
  return rows.map(rowFromDb);
}

/** True when some visible op (one `listLogs` can return) has a seq in `from..to`, whatever its scope. */
export function anyVisibleBetween(db: Db, from: number, to: number): boolean {
  if (from > to) return false;
  return (
    db
      .prepare(`SELECT 1 FROM ops l WHERE l.seq BETWEEN ? AND ? AND ${TOUCH_OP_FILTER} LIMIT 1`)
      .get(from, to) !== undefined
  );
}

/**
 * Return the latest seq currently in the table (or 0 if empty). Used
 * by `mu log --tail` to start the cursor at "now" so the subscriber
 * only sees NEW entries unless they explicitly pass `--since 0`.
 */
export function latestSeq(db: Db, workstream?: string): number {
  // MUST stay consistent with listLogs' row set — this is the cursor
  // INTO it. When the two disagreed (a filter here that listLogs did
  // not apply, or vice versa) `--tail` started past rows the non-tail
  // view had already shown and silently skipped them.
  if (workstream === undefined) {
    const row = db.prepare(`SELECT MAX(seq) AS s FROM ops l WHERE ${TOUCH_OP_FILTER}`).get() as {
      s: number | null;
    };
    return row.s ?? 0;
  }
  const max = (scope: { sql: string; params: unknown[] }) =>
    (
      db
        .prepare(`SELECT MAX(seq) AS s FROM ops l WHERE ${scope.sql} AND ${TOUCH_OP_FILTER}`)
        .get(...scope.params) as { s: number | null }
    ).s;
  return max(recentScope(workstream)) ?? max(scopeFor(db, workstream)) ?? 0;
}

/**
 * Record a change that NO capture trigger can see.
 *
 * The triggers in src/capture.ts cover the four **portable** tables
 * (workstreams, tasks, task_edges, task_notes), so every task and
 * workstream mutation is already an op with a real `intent` and a real
 * natural key. Anything that mutates one of those tables must NOT call
 * this: it would write a second, prose, intent-less copy of a change the
 * trigger already captured with a real intent.
 *
 * What legitimately remains is state that lives OUTSIDE those tables:
 *
 *   agent.*      spawn / close / free / adopt / kick — `agents` is
 *                machine-local (it holds `pane_id`), so there is no
 *                trigger and never will be. The `worktrees` registry is
 *                machine-local too (absolute paths); its changes ride the
 *                agent.spawn / agent.close lines.
 *   agent.stall  a pure observation; nothing is mutated.
 *
 * `intent` is REQUIRED (and typed), not optional, because the whole
 * point is that these rows render through the same formatter as
 * captured ops. An intent-less op cannot be rendered without
 * prefix-matching prose, which is the brittleness
 * (`classifyEventVerb`, `CLAIM_EVENT_PREFIX`) the ops log deletes.
 *
 * When `source` is omitted, it resolves via `resolveActorIdentitySync()`
 * (`$MU_AGENT_NAME` > `$USER` > `'orchestrator'`), so actor-initiated
 * events attribute the caller and resolve `actor_role`. Genuinely system
 * or passive events must pass an explicit system actor (`"system"`,
 * `"reaper"`, ...) so `resolveActorRole` yields `null`.
 *
 * These entities are deliberately NOT in SYNCED_ENTITIES: every one of
 * them describes something about THIS machine (a pane id, a filesystem
 * path) that is meaningless on a peer. They are still recorded, so
 * `mu log` and the TUI show them locally.
 */
export function emitEvent(
  db: Db,
  workstream: string | null,
  intent: LocalIntent,
  payload: string,
  source: string = resolveActorIdentitySync(),
): void {
  appendLog(db, { workstream, source, kind: entityForIntent(intent), payload, intent });
}

/**
 * Intents for changes no trigger can capture. Closed union rather than
 * `string` so a typo is a compile error and the set stays auditable —
 * `mu log`'s formatter (src/log-render.ts) switches on exactly these.
 */
export type LocalIntent =
  | "agent.spawn"
  | "agent.spawn_failed"
  | "agent.close"
  | "agent.adopt"
  | "agent.reattach"
  | "agent.kick"
  | "agent.send"
  | "agent.abort"
  | "agent.model"
  | "agent.stall"
  | "host.acquire"
  | "host.release"
  | "host.exec";

/** Entity for a local intent: the token before the dot. Keeps
 *  `entity`/`intent` consistent by construction instead of asking each
 *  call site to pass both and agree. */
function entityForIntent(intent: LocalIntent): string {
  const dot = intent.indexOf(".");
  return dot === -1 ? intent : intent.slice(0, dot);
}

// ─── claim attribution ─────────────────────────────────────────────
//
// mu once stored claim attribution as PROSE and re-parsed it: a
// tab-delimited `task.claim<TAB><id><TAB>actor=<a><TAB>...` prefix was
// bolted onto the payload precisely because prefix-matching the prose
// was brittle. Two helpers then
// existed only to put that prefix on and take it back off.
//
// The ops log makes all of it unnecessary. `withOpContext` seeds
// op_ctx.actor, the capture trigger copies it into `ops.actor`, and
// the intent is `task.claim`. So attribution is two indexed columns,
// not a string to parse — including on the `--self` path, where
// tasks.owner_id stays NULL by design and the payload therefore
// CANNOT name the actor. Reading ops.actor is the whole fix.

/** The most recent `task.claim` op for a task: its actor and when.
 *
 *  `ops.key` is the natural key, so the task's own ops are keyed
 *  '<ws>/<localId>' exactly — no LIKE, no wildcard escaping, and no
 *  way for `foo` to cross-match `foo_2`. Unbounded by design: the old
 *  limit=100 ceiling silently dropped attribution on long-lived
 *  workstreams. */
function lastClaimOp(
  db: Db,
  workstream: string,
  localId: string,
): { actor: string | null; created_at: string } | null {
  const row = db
    .prepare(
      `SELECT actor, created_at FROM ops
        WHERE entity = 'task' AND key = ? AND intent = 'task.claim'
        ORDER BY seq DESC LIMIT 1`,
    )
    .get(`${workstream}/${localId}`) as { actor: string | null; created_at: string } | undefined;
  return row ?? null;
}

/**
 * Actor of the most recent claim of this task. Surfaces "who is working
 * on this" when `tasks.owner_id IS NULL` — the `--self` anonymous-claim
 * path. Null when the task was never claimed.
 */
export function lastClaimActor(db: Db, workstream: string, localId: string): string | null {
  return lastClaimOp(db, workstream, localId)?.actor ?? null;
}

/**
 * Find the `created_at` timestamp of the most recent claim of a task.
 *
 * Used by `mu task notes --since-claim` to slice the note timeline at
 * the most recent claim, so an operator dispatching a worker sees only
 * the post-claim notes (the spec was written before the claim; the
 * worker's progress lands after).
 *
 * Returns null when the task was never claimed — `--since-claim` then
 * degrades gracefully to no filter.
 */
export function lastClaimEventAt(db: Db, workstream: string, localId: string): string | null {
  return lastClaimOp(db, workstream, localId)?.created_at ?? null;
}

// ─── what an op IS ────────────────────────────────────────────────────
//
// Read `intent` (+ `key` + named payload fields), as src/log-render.ts does.
// Never string-match a payload to decide what an op is: rewording breaks it.
