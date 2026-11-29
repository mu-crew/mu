// mu — `mu decision record|show|list|capabilities` (typed decision sets,
// src/decisions.ts): the handlers take parsed arguments and return the JSON
// data; `wireDecisionCommands` hangs them on commander. Exit codes are
// classifyError's (src/cli/handle.ts): bad shape 2, missing live scope 3
// (TaskNotFoundError), stale CAS 4, unreadable DB 5.
//
// `capabilities` is the one probe that must not touch state: it resolves the
// writer's DB path, opens it READ-ONLY and never goes through `handle()`
// (which imports state and opens the DB writable). No create, import,
// migration, ingest or flush.

import { existsSync } from "node:fs";
import type { Command } from "commander";
import type { TaskKey } from "../action-context.js";
import { emitJson, handle, JSON_OPT, resolveEntityRef, WORKSTREAM_OPT } from "../cli.js";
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
import { muTable, pc } from "../output.js";
import { handleWithoutDb } from "./handle.js";
import { readStdinText, STDIN_ARG } from "./stdin.js";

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

// ─── Commander wiring ─────────────────────────────────────────────────

interface WsJson {
  workstream?: string;
  json?: boolean;
}

const short = (id: string): string => id.slice(0, 12);

function printRead(goal: string, setId: string, read: DecisionRead): void {
  console.log(`${goal} set ${setId}: ${read.state}`);
  if (read.heads.length > 0) console.log(`heads: ${read.heads.map(short).join(", ")}`);
  for (const r of read.revisions)
    console.log(
      `  ${short(r.id)}  ${r.author}  ${read.hlcById[r.id] ?? ""}  parents: ${
        r.parents.length === 0 ? "root" : r.parents.map(short).join(", ")
      }`,
    );
  if (read.current !== null) {
    for (const d of read.current.dispositions)
      console.log(`  ${d.verdict.padEnd(5)} ${d.ref}${d.reason === "" ? "" : `: ${d.reason}`}`);
    console.log(`rationale: ${read.current.rationale}`);
  }
  if (read.invalid.length > 0)
    console.log(pc.yellow(`invalid: ${read.invalid.map(short).join(", ")}`));
  if (read.foreign.length > 0)
    console.log(pc.dim(`${read.foreign.length} revision(s) under another roster (audit only)`));
}

export function wireDecisionCommands(program: Command): void {
  const d = program
    .command("decision")
    .description("Typed decision sets: which arms of a goal's set were kept, dropped or deferred");
  d.command("record <goal-id>")
    .description(
      "Record one decision revision from a JSON object (setId, parents, candidates, dispositions, evidence, rationale, legacyNote). parents must name every current head ([] for a root); the same body replays; stale parents exit 4",
    )
    .requiredOption("--input <json>", "the decision JSON (`-` reads stdin)")
    .requiredOption("--author <name>", "who decided")
    .option(...WORKSTREAM_OPT)
    .option(...JSON_OPT)
    .action(function (goalId: string) {
      const opts = (this as Command).optsWithGlobals() as WsJson & {
        input: string;
        author: string;
      };
      return handle(async (db) => {
        const ref = await resolveEntityRef(db, goalId, opts, "task");
        const input = opts.input === STDIN_ARG ? await readStdinText("--input") : opts.input;
        const r = decisionRecord(db, {
          goal: ref.name,
          workstream: ref.workstream,
          input,
          author: opts.author,
        });
        if (opts.json) return emitJson(r);
        console.log(
          `${r.replayed ? "replayed" : "recorded"} decision ${short(r.record.id)} on ${r.record.goal} set ${r.record.setId}`,
        );
      }, this as Command)();
    });
  d.command("show <goal-id>")
    .description("One set's state (none, decided, conflict), heads and revision history")
    .requiredOption("--set <set-id>", "the decision set")
    .option(...WORKSTREAM_OPT)
    .option(...JSON_OPT)
    .action(function (goalId: string) {
      const opts = (this as Command).optsWithGlobals() as WsJson & { set: string };
      return handle(async (db) => {
        const ref = await resolveEntityRef(db, goalId, opts, "task");
        const read = decisionShow(db, {
          goal: ref.name,
          workstream: ref.workstream,
          setId: opts.set,
        });
        if (opts.json) return emitJson(read);
        printRead(`${ref.workstream}/${ref.name}`, opts.set, read);
      }, this as Command)();
    });
  d.command("list <goal-id>")
    .description("Every decision set of a goal with its state and heads")
    .option(...WORKSTREAM_OPT)
    .option(...JSON_OPT)
    .action(function (goalId: string) {
      const opts = (this as Command).optsWithGlobals() as WsJson;
      return handle(async (db) => {
        const ref = await resolveEntityRef(db, goalId, opts, "task");
        const r = decisionList(db, { goal: ref.name, workstream: ref.workstream });
        if (opts.json) return emitJson(r);
        if (r.sets.length === 0) {
          console.log(`no decision sets on ${r.goal}`);
          return;
        }
        const t = muTable({ head: ["SET", "STATE", "HEADS", "REVISIONS"] });
        for (const s of r.sets)
          t.push([s.setId, s.state, s.heads.map(short).join(", "), String(s.revisions)]);
        console.log(t.toString());
      }, this as Command)();
    });
  d.command("capabilities")
    .description(
      "Whether this DB carries typed records: schema and capture stamps, DB path, segment versions. Opens the DB read-only; never creates, imports, migrates or syncs",
    )
    .option(...JSON_OPT)
    .action(function () {
      const opts = (this as Command).optsWithGlobals() as { json?: boolean };
      return handleWithoutDb(async () => {
        const r = decisionCapabilities();
        if (opts.json) return emitJson(r);
        console.log(`db: ${r.dbPath}`);
        console.log(`schema: ${r.schema ?? "-"}  capture: ${r.capture ?? "-"}`);
        console.log(`typed records: ${r.typedRecords ? "yes" : "no"}`);
        console.log(`segments: read ${r.segmentRead.join(",")}, write ${r.segmentWrite}`);
      }, this as Command)();
    });
}
