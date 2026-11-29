// mu — `mu landing record|list` handlers (typed landing receipts,
// src/landings.ts). Commander wiring and the error envelope are unit M5's
// (src/cli.ts, src/cli/handle.ts); these take parsed arguments and return
// the JSON data. Exit codes ride on the errors (`exitCode`): bad shape 2,
// missing live scope 3, stale completion or Git refusal 4, unreadable Git 5.

import type { TaskKey } from "../action-context.js";
import type { Db } from "../db.js";
import { requireLiveTask } from "../decisions.js";
import {
  type LandingReceipt,
  type RecordLandingOptions,
  type RecordLandingResult,
  readLandingCompletion,
  readLandingReceipts,
  recordLandingReceipt,
} from "../landings.js";
import { scopeKey } from "./decisions.js";

export interface LandingRecordArgs extends Omit<RecordLandingOptions, "unit" | "actionContext"> {
  unit: string;
  workstream: string;
}

/** `mu landing record <unit-id> -w <ws> --repo … --target … --target-sha …
 *  --completion … --source-sha … --landed-sha … --mode … --author … --json`. */
export function landingRecord(
  db: Db,
  args: LandingRecordArgs,
): Pick<RecordLandingResult, "record" | "replayed"> {
  const { unit, workstream, ...rest } = args;
  const r = recordLandingReceipt(db, { ...rest, unit: scopeKey("unit", unit, workstream) });
  return { record: r.record, replayed: r.replayed };
}

/** `mu landing list <unit-id> -w <ws> --json`: the current completion's receipts. */
export function landingList(
  db: Db,
  args: { unit: string; workstream: string },
): { unit: TaskKey; completion: string | null; receipts: LandingReceipt[] } {
  const unit = scopeKey("unit", args.unit, args.workstream);
  requireLiveTask(db, unit);
  return {
    unit,
    completion: readLandingCompletion(db, unit),
    receipts: readLandingReceipts(db, unit),
  };
}
