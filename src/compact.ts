// mu — keep mu.db slim: `mu db compact` and `mu db forget`.
//
// The ops log is append-only except for these two operator verbs. Both
// rewrite history on THIS machine only and never touch sync segments:
//
// - compact: a note tombstone (`op='del'`) whose key also has a put in
//   the log carries a copy of that put's row. apply's delete reads the put, so the copy is dead weight; blank it
//   to `{}`. Capture stopped writing these copies (src/capture.ts
//   noteTombstonePayload); this applies the same rule to old rows.
// - forget: delete every op of named, torn-down workstreams. Their rows
//   are already gone from the live tables, so rebuild and drift stay
//   consistent; what is lost is the teardown's history, on purpose.
//
// Neither is reached by a trigger or a sync path. The CLI backs up the
// DB first and runs the drift check after.

import type { Db } from "./db.js";
import { forgetTypedRecords } from "./decisions.js";
import { OPS_ENTITIES_SQL } from "./logs.js";
import { say } from "./messages.js";

/** Note tombstones whose payload is redundant: the newest earlier put under
 *  the same key describes the same note (author, content, created_at). A
 *  tombstone whose key now belongs to ANOTHER note (ids reassigned by a
 *  rebuild) carries the only record of what died; blanking it would make
 *  apply kill the wrong note. */
const REDUNDANT_TOMBSTONES_SQL = `
  SELECT d.seq AS seq, length(d.payload) AS bytes
    FROM ops d
   WHERE d.entity = 'note' AND d.op = 'del' AND d.payload <> '{}'
     AND (SELECT json_extract(p.payload, '$.author') IS json_extract(d.payload, '$.author')
              AND json_extract(p.payload, '$.content') IS json_extract(d.payload, '$.content')
              AND json_extract(p.payload, '$.created_at') IS json_extract(d.payload, '$.created_at')
            FROM ops p
           WHERE p.entity = 'note' AND p.key = d.key AND p.op = 'put' AND p.seq < d.seq
           ORDER BY p.seq DESC LIMIT 1)`;

export interface CompactPlan {
  /** Note tombstones that would be blanked. */
  tombstones: number;
  /** Payload bytes those tombstones carry now. */
  bytes: number;
}

export function planCompact(db: Db): CompactPlan {
  const r = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM (${REDUNDANT_TOMBSTONES_SQL})`,
    )
    .get() as { n: number; b: number };
  return { tombstones: r.n, bytes: r.b };
}

/** Blank every redundant note tombstone, in one transaction. */
export function compact(db: Db): CompactPlan {
  const plan = planCompact(db);
  db.transaction(() => {
    db.prepare(
      `UPDATE ops SET payload = '{}' WHERE seq IN (SELECT seq FROM (${REDUNDANT_TOMBSTONES_SQL}))`,
    ).run();
  }).immediate();
  return plan;
}

/** The ops one workstream's history occupies: the workstream op itself,
 *  and every op keyed under it (`<ws>/...`: tasks, notes, edges, agents,
 *  worktrees, waves). The key range ['<ws>', '<ws>0') ('0' is the byte
 *  after '/') seeks idx_ops_entity_key once per entity; the exact test
 *  after it drops siblings such as '<ws>-2'. A bare `substr(key, …)` test, or
 *  an OR around the range, scanned all of ops per candidate. The entity list
 *  is read from the data so legacy and future entities are covered. */
export const WORKSTREAM_OPS_WHERE = `(entity IN (${OPS_ENTITIES_SQL}) AND key >= @ws AND key < @ws || '0'
  AND (key = @ws OR substr(key, 1, length(@ws) + 1) = @ws || '/'))`;

export interface ForgetCandidate {
  name: string;
  /** ISO time of its latest teardown. */
  tornDownAt: string;
  ops: number;
  /** Payload bytes of those ops (the on-disk share is about twice this,
   *  with the row overhead and the four ops indexes). */
  bytes: number;
}

/** Why a name cannot be forgotten. */
export type ForgetRefusal = "live" | "never-torn-down";

export interface ForgetPlan {
  candidates: ForgetCandidate[];
  refused: { name: string; why: ForgetRefusal }[];
}

/** A forget plan went stale before its apply: another connection recreated,
 *  wrote to or tore down again a planned workstream. Nothing was deleted.
 *  Exit 4. */
export class ForgetPlanChangedError extends Error {
  override readonly name = "ForgetPlanChangedError";
  constructor(public readonly workstream: string) {
    super(say("forget.changed", workstream));
  }
}

const TORN_DOWN_SQL = `SELECT key AS name, MAX(created_at) AS at
   FROM ops
  WHERE entity = 'workstream' AND op = 'del'
    AND intent = 'workstream.teardown'
    AND key NOT IN (SELECT name FROM workstreams)`;

function costOf(db: Db): (r: { name: string; at: string }) => ForgetCandidate {
  const cost = db.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(length(payload)), 0) AS b FROM ops WHERE ${WORKSTREAM_OPS_WHERE}`,
  );
  return (r) => {
    const c = cost.get({ ws: r.name }) as { n: number; b: number };
    return { name: r.name, tornDownAt: r.at, ops: c.n, bytes: c.b };
  };
}

/** Every torn-down workstream that is not live again, largest first. */
export function listForgetCandidates(db: Db): ForgetCandidate[] {
  const names = db.prepare(`${TORN_DOWN_SQL} GROUP BY key`).all() as {
    name: string;
    at: string;
  }[];
  return names.map(costOf(db)).sort((a, b) => b.bytes - a.bytes);
}

export function planForget(db: Db, names: readonly string[]): ForgetPlan {
  const all = new Map(listForgetCandidates(db).map((c) => [c.name, c]));
  const live = new Set(
    (db.prepare("SELECT name FROM workstreams").all() as { name: string }[]).map((r) => r.name),
  );
  const plan: ForgetPlan = { candidates: [], refused: [] };
  for (const name of new Set(names)) {
    const c = all.get(name);
    if (c) plan.candidates.push(c);
    else plan.refused.push({ name, why: live.has(name) ? "live" : "never-torn-down" });
  }
  return plan;
}

/** Delete every op of the plan's candidates, in one transaction. Irreversible.
 *  The plan is re-checked under the same write lock that deletes: a
 *  candidate that is live again, torn down again or holds other ops than
 *  planned throws ForgetPlanChangedError and nothing is deleted. A check
 *  outside the lock would let a recreate land between it and the delete. */
export function forget(db: Db, plan: ForgetPlan): { ops: number } {
  const del = db.prepare(`DELETE FROM ops WHERE ${WORKSTREAM_OPS_WHERE}`);
  const tornDown = db.prepare(`${TORN_DOWN_SQL} AND key = ? GROUP BY key`);
  const cost = costOf(db);
  let ops = 0;
  db.transaction(() => {
    for (const c of plan.candidates) {
      const r = tornDown.get(c.name) as { name: string; at: string } | undefined;
      const now = r === undefined ? undefined : cost(r);
      if (now?.tornDownAt !== c.tornDownAt || now.ops !== c.ops || now.bytes !== c.bytes)
        throw new ForgetPlanChangedError(c.name);
      ops += del.run({ ws: c.name }).changes;
      // The typed projections of the scope go with its ops (no tombstone, no op).
      forgetTypedRecords(db, c.name);
    }
  }).immediate();
  return { ops };
}
