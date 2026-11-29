// mu — op identity on ingest: the ONE comparator every ingest path runs on
// an op whose `(machine_id, hlc)` is already recorded, and the shared
// "advance the clock, apply, record" tail. Split out of segments.ts
// (1500-LOC cap); segments.ts re-exports `applyIncomingOp`.
//
// `(machine_id, hlc)` names one op everywhere. A second delivery of that
// identity is either the same op (a no-op for projection) or a different
// op wearing a used identity, which nothing may paper over. Monotonic
// segment ingest, a re-appended block, `--repair`, a conflict copy and
// `sync --from` all go through `compareRecorded`, so they cannot disagree
// about which is which.

import { canonicalJson } from "./action-context.js";
import { applyOp, isTypedRecordOp, type Op } from "./apply.js";
import { type Db, prepareCached } from "./db.js";
import { receiveHlc } from "./hlc.js";
import { singleLinePayload } from "./segment-line.js";

/** An op arrived under an identity already recorded with another body.
 *  Segment ingest reports it as an `op-conflict` line defect; `sync --from`
 *  lets it abort the whole snapshot. */
export class OpConflictError extends Error {
  constructor(
    readonly machineId: string,
    readonly hlc: string,
    readonly detail: string,
  ) {
    super(`op ${hlc} from ${machineId} conflicts with the recorded op: ${detail}`);
    this.name = "OpConflictError";
  }
}

/** What the log already holds under an incoming op's identity. */
export type Recorded =
  | { kind: "absent" }
  /** The same op. `enrich`: the stored context is legacy SQL NULL and the
   *  incoming op carries an explicit value, which fills it (one way). */
  | { kind: "identical"; enrich: boolean }
  | { kind: "conflict"; detail: string };

interface StoredOp {
  entity: string;
  key: string;
  op: string;
  group_id: string;
  actor: string | null;
  intent: string | null;
  payload: string;
  action_context: string | null;
}

/** A payload as compared: the stored-text rule (no line breaks in JSON),
 *  and a typed body canonicalized. Arbitrary legacy JSON is never
 *  re-serialized (that would round numbers and merge keys). */
function normalPayload(op: { entity: string; intent?: string | null }, payload: string): string {
  if (isTypedRecordOp(op)) {
    try {
      return canonicalJson(JSON.parse(payload));
    } catch {
      return payload;
    }
  }
  return singleLinePayload(payload);
}

function normalContext(text: string): string {
  try {
    return canonicalJson(JSON.parse(text));
  } catch {
    return text;
  }
}

/** Compare `op` with the op recorded under its identity. Entity, key, op,
 *  group, actor, intent, payload and context; never `seq`, ingest time or
 *  provenance the wire does not carry. A `note` `del` may differ in payload
 *  when either side is the compacted `{}` (`mu db compact`). */
export function compareRecorded(db: Db, op: Op): Recorded {
  const row = prepareCached(
    db,
    `SELECT entity, key, op, group_id, actor, intent, payload, action_context
       FROM ops WHERE machine_id = ? AND hlc = ?`,
  ).get(op.machineId, op.hlc) as StoredOp | undefined;
  if (row === undefined) return { kind: "absent" };
  const fields: [string, string | null, string | null][] = [
    ["entity", row.entity, op.entity],
    ["key", row.key, op.key],
    ["op", row.op, op.op],
    ["group", row.group_id, op.groupId],
    ["actor", row.actor, op.actor ?? null],
    ["intent", row.intent, op.intent ?? null],
  ];
  for (const [name, mine, theirs] of fields) {
    if (mine !== theirs)
      return {
        kind: "conflict",
        detail: `${name} ${JSON.stringify(theirs)} != ${JSON.stringify(mine)}`,
      };
  }
  const compacted = op.entity === "note" && op.op === "del";
  if (
    !(compacted && (row.payload === "{}" || op.payload === "{}")) &&
    normalPayload(op, row.payload) !== normalPayload(op, op.payload)
  ) {
    return { kind: "conflict", detail: "payload differs" };
  }
  const incoming = op.actionContext ?? null;
  if (incoming === null) return { kind: "identical", enrich: false };
  if (row.action_context === null) return { kind: "identical", enrich: true };
  if (normalContext(row.action_context) !== normalContext(incoming))
    return { kind: "conflict", detail: "action context differs" };
  return { kind: "identical", enrich: false };
}

/**
 * Apply ONE incoming op and record it in the local `ops` table.
 *
 * The shared tail of every ingest path: segment ingest (src/segments.ts)
 * and `mu sync --from <peer.db>` (src/sync.ts), a different READER over the
 * same semantics. One copy, so neither can silently stop advancing the
 * clock or comparing identities.
 *
 *   1. `compareRecorded`: a conflict throws `OpConflictError` before any
 *      effect. An identical delivery projects nothing (a compacted note
 *      tombstone is never restored), and may only fill a legacy NULL
 *      context.
 *   2. `receiveHlc`, so anything we mint afterwards sorts above the op.
 *   3. `applyOp` (capture-suppressed: no echo op), which throws
 *      `TypedOpInvalidError` for a malformed typed record.
 *   4. Record the op, with its context as delivered (SQL NULL from a legacy
 *      source, explicit JSON from v3). INSERT OR IGNORE keeps "re-read from
 *      zero" the universal repair.
 */
export function applyIncomingOp(db: Db, op: Op): { changed: boolean; duplicate: boolean } {
  const seen = compareRecorded(db, op);
  if (seen.kind === "conflict") throw new OpConflictError(op.machineId, op.hlc, seen.detail);
  receiveHlc(db, op.hlc);
  if (seen.kind === "identical") {
    if (seen.enrich) {
      prepareCached(
        db,
        `UPDATE ops SET action_context = ?
          WHERE machine_id = ? AND hlc = ? AND action_context IS NULL`,
      ).run(op.actionContext ?? null, op.machineId, op.hlc);
    }
    return { changed: false, duplicate: true };
  }
  const result = applyOp(db, op);
  prepareCached(
    db,
    `INSERT OR IGNORE INTO ops
       (hlc, machine_id, group_id, actor, intent, entity, key, op, payload, created_at,
        action_context)
     VALUES (@hlc, @machineId, @groupId, @actor, @intent, @entity, @key, @op, @payload, @createdAt,
             @actionContext)`,
  ).run({
    hlc: op.hlc,
    machineId: op.machineId,
    groupId: op.groupId,
    actor: op.actor ?? null,
    intent: op.intent ?? null,
    entity: op.entity,
    key: op.key,
    op: op.op,
    payload: op.payload,
    createdAt: new Date().toISOString(),
    actionContext: op.actionContext ?? null,
  });
  return { changed: result.changed, duplicate: false };
}

const hasContextColumn = new WeakMap<Db, boolean>();

/** Whether `db`'s `ops` has `action_context`. A read-only open skips
 *  `upgradeSchema`, so a pre-15 source (an import fixture, a peer's copied
 *  DB) lacks it; its ops read as legacy absence (SQL NULL). */
export function opsHasActionContext(db: Db): boolean {
  let known = hasContextColumn.get(db);
  if (known === undefined) {
    known = (db.prepare("PRAGMA table_info(ops)").all() as { name: string }[]).some(
      (c) => c.name === "action_context",
    );
    hasContextColumn.set(db, known);
  }
  return known;
}

/** The SELECT expression for `ops.action_context` on `db`. */
export function actionContextColumn(db: Db): string {
  return opsHasActionContext(db) ? "action_context" : "NULL AS action_context";
}

/** The publish predicate, in SQL: a synced entity, and for a typed entity
 *  only under its reserved intent (prose under those names is log-only).
 *  Pending lines and the unpublished-op count both use it. */
export function publishPredicate(syncedEntitiesSql: string): string {
  return `entity IN (${syncedEntitiesSql})
        AND (entity NOT IN ('decision', 'landing') OR intent IS (entity || '.record'))`;
}
