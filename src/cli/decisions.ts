// mu — `mu decision record|show|list|capabilities` handlers (typed decision
// sets, src/decisions.ts). Commander wiring and the error envelope live in
// src/cli.ts / src/cli/handle.ts (unit M5); these take parsed arguments and
// return the JSON data. Exit codes ride on the errors (`exitCode`): bad
// shape 2, missing live scope 3 (TaskNotFoundError), stale CAS 4, unreadable
// DB 5.
//
// `capabilities` is the one probe that must not touch state: it resolves the
// writer's DB path, opens it READ-ONLY and never goes through `handle()`
// (which imports state and opens the DB writable). No create, import,
// migration, ingest or flush.

import { existsSync } from "node:fs";
import type { TaskKey } from "../action-context.js";
import { type Db, defaultDbPath, openDb } from "../db.js";
import {
  type DecisionRead,
  type DecisionSetSummary,
  listDecisionSets,
  type RecordCapabilities,
  type RecordDecisionResult,
  readDecisionSet,
  readRecordCapabilities,
  recordDecisionSet,
  TypedRecordInputError,
} from "../decisions.js";

/** `<workstream>/<id>` from the positional id and `-w`. */
export function scopeKey(what: string, id: string, workstream: string): TaskKey {
  if (id.includes("/"))
    throw new TypedRecordInputError(`${what} ${JSON.stringify(id)}: pass the bare id with -w`);
  return `${workstream}/${id}`;
}

export interface DecisionRecordArgs {
  goal: string;
  workstream: string;
  /** The stdin text: one JSON object (DecisionInput). */
  input: string;
  author: string;
}

/** `mu decision record <goal-id> -w <ws> --input - --author <name> --json`. */
export function decisionRecord(
  db: Db,
  args: DecisionRecordArgs,
): Pick<RecordDecisionResult, "record" | "replayed"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args.input);
  } catch {
    throw new TypedRecordInputError("--input is not valid JSON");
  }
  const r = recordDecisionSet(db, {
    goal: scopeKey("goal", args.goal, args.workstream),
    input: parsed,
    author: args.author,
  });
  return { record: r.record, replayed: r.replayed };
}

/** `mu decision show <goal-id> -w <ws> --set <set-id> --json`. */
export function decisionShow(
  db: Db,
  args: { goal: string; workstream: string; setId: string; candidates?: readonly string[] },
): DecisionRead {
  return readDecisionSet(
    db,
    scopeKey("goal", args.goal, args.workstream),
    args.setId,
    args.candidates !== undefined ? { expectedCandidates: args.candidates } : {},
  );
}

/** `mu decision list <goal-id> -w <ws> --json`. */
export function decisionList(
  db: Db,
  args: { goal: string; workstream: string },
): { goal: TaskKey; sets: DecisionSetSummary[] } {
  const goal = scopeKey("goal", args.goal, args.workstream);
  return { goal, sets: listDecisionSets(db, goal) };
}

export interface CapabilitiesReport extends RecordCapabilities {
  dbPath: string;
  segmentRead: number[];
  segmentWrite: number;
}

/** `mu decision capabilities --json`: read-only, never through `handle()`. */
export function decisionCapabilities(opts: { dbPath?: string } = {}): CapabilitiesReport {
  const dbPath = opts.dbPath ?? defaultDbPath();
  const segments = { segmentRead: [2, 3], segmentWrite: 3 };
  if (!existsSync(dbPath))
    return { dbPath, schema: null, capture: null, typedRecords: false, ...segments };
  const db = openDb({ path: dbPath, readonly: true });
  try {
    return { dbPath, ...readRecordCapabilities(db), ...segments };
  } finally {
    db.close();
  }
}
