// mu — `mu landing record|list` (typed landing receipts, src/landings.ts):
// the handlers take parsed arguments and return the JSON data;
// `wireLandingCommands` hangs them on commander. Exit codes are
// classifyError's (src/cli/handle.ts): bad shape 2, missing live scope 3,
// stale completion or Git refusal 4, unreadable Git 5.

import type { Command } from "commander";
import type { TaskKey } from "../action-context.js";
import { emitJson, handle, JSON_OPT, resolveEntityRef, WORKSTREAM_OPT } from "../cli.js";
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
import { muTable } from "../output.js";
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

// ─── Commander wiring ─────────────────────────────────────────────────

interface RecordFlags {
  workstream?: string;
  json?: boolean;
  repo: string;
  target: string;
  targetSha: string;
  completion: string;
  sourceSha: string;
  landedSha: string;
  mode: string;
  baseSha?: string;
  legacyNote?: string;
  author: string;
}

const short = (sha: string): string => sha.slice(0, 12);

export function wireLandingCommands(program: Command): void {
  const l = program
    .command("landing")
    .description("Typed landing receipts: where one completion of a unit landed in Git");
  l.command("record <unit-id>")
    .description(
      "Record that a CLOSED/done unit's completion landed on a branch, verified now in --repo (read-only Git). ancestor: source = landed, with a base; attested: source != landed. Stale or refused: exit 4; unreadable Git: 5",
    )
    .requiredOption("--repo <dir>", "absolute checkout root to verify in (never stored)")
    .requiredOption("--target <branch>", "the named branch it landed on")
    .requiredOption("--target-sha <oid>", "the branch tip it was checked against")
    .requiredOption("--completion <hlc>", "the unit's completion (mu landing list)")
    .requiredOption("--source-sha <oid>", "the commit that was landed")
    .requiredOption("--landed-sha <oid>", "the commit on the branch that carries it")
    .requiredOption("--mode <mode>", "ancestor | attested")
    .option("--base-sha <oid>", "the base the source branched from")
    .option("--legacy-note <hlc>", "the LANDED note this receipt imports")
    .requiredOption("--author <name>", "who recorded it")
    .option(...WORKSTREAM_OPT)
    .option(...JSON_OPT)
    .action(function (unitId: string) {
      const opts = (this as Command).optsWithGlobals() as RecordFlags;
      return handle(async (db) => {
        const ref = await resolveEntityRef(db, unitId, opts, "task");
        const r = landingRecord(db, {
          unit: ref.name,
          workstream: ref.workstream,
          repo: opts.repo,
          target: opts.target,
          targetSha: opts.targetSha,
          completion: opts.completion,
          sourceSha: opts.sourceSha,
          landedSha: opts.landedSha,
          mode: opts.mode as RecordLandingOptions["mode"],
          author: opts.author,
          ...(opts.baseSha !== undefined ? { baseSha: opts.baseSha } : {}),
          ...(opts.legacyNote !== undefined ? { legacyNote: opts.legacyNote } : {}),
        });
        if (opts.json) return emitJson(r);
        console.log(
          `${r.replayed ? "replayed" : "recorded"} landing ${short(r.record.id)}: ${r.record.unit} ${short(r.record.landedSha)} on ${r.record.targetRef}`,
        );
      }, this as Command)();
    });
  l.command("list <unit-id>")
    .description(
      "The unit's current completion and its landing receipts (records, not a Git verdict)",
    )
    .option(...WORKSTREAM_OPT)
    .option(...JSON_OPT)
    .action(function (unitId: string) {
      const opts = (this as Command).optsWithGlobals() as { workstream?: string; json?: boolean };
      return handle(async (db) => {
        const ref = await resolveEntityRef(db, unitId, opts, "task");
        const r = landingList(db, { unit: ref.name, workstream: ref.workstream });
        if (opts.json) return emitJson(r);
        console.log(`${r.unit} completion: ${r.completion ?? "none (not CLOSED/done)"}`);
        if (r.receipts.length === 0) {
          console.log("no landing receipts");
          return;
        }
        const t = muTable({ head: ["RECEIPT", "TARGET", "SOURCE", "LANDED", "MODE", "AUTHOR"] });
        for (const x of r.receipts)
          t.push([
            short(x.id),
            x.targetRef,
            short(x.sourceSha),
            short(x.landedSha),
            x.mode,
            x.author,
          ]);
        console.log(t.toString());
      }, this as Command)();
    });
}
