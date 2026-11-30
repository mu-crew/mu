// mu — `mu decision record|show|list|capabilities` (typed decision sets,
// src/decisions.ts): the handlers take parsed arguments and return the JSON
// data; `wireDecisionCommands` hangs them on commander. Exit codes are
// classifyError's (src/cli/handle.ts): bad shape 2, missing live scope 3
// (TaskNotFoundError), stale CAS 4, unreadable DB 5.
//
// `capabilities` is the one probe that must not touch state: it resolves the
// writer's DB path (refusing a remote workspace like the writer), opens it
// READ-ONLY and never goes through `handle()` (which imports state and opens
// the DB writable). No create, import, migration, ingest or flush, and no
// `-wal`/`-shm` sidecar on a closed WAL-mode DB.

import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import Database from "better-sqlite3";
import type { Command } from "commander";
import type { TaskKey } from "../action-context.js";
import { emitJson, handle, JSON_OPT, resolveEntityRef, WORKSTREAM_OPT } from "../cli.js";
import { type Db, defaultDbPath, openDb, refuseRemoteWorkspace } from "../db.js";
import {
  type DecisionRead,
  type DecisionSetSummary,
  type ImportLegacyResult,
  importLegacyDecisionChain,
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

export interface DecisionImportArgs {
  goal: string;
  workstream: string;
  /** The stdin text: `{setId, revisions, expectedNoteSnapshot?}`. */
  input: string;
  author: string;
  /** `--expected-note-snapshot`; else the input's `expectedNoteSnapshot`. */
  expectedNoteSnapshot?: string;
}

const IMPORT_KEYS = ["setId", "revisions", "expectedNoteSnapshot"];

/** `mu decision record <goal-id> -w <ws> --import-legacy --input - --author <name>
 *  [--expected-note-snapshot <token>] --json`: one set's legacy chain, all or nothing. */
export function decisionImportLegacy(
  db: Db,
  args: DecisionImportArgs,
): Pick<ImportLegacyResult, "records" | "replayed"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args.input);
  } catch {
    throw new TypedRecordInputError("--input is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new TypedRecordInputError(
      "--import-legacy input is an object {setId, revisions, expectedNoteSnapshot}",
    );
  const o = parsed as Record<string, unknown>;
  for (const k of Object.keys(o))
    if (!IMPORT_KEYS.includes(k)) throw new TypedRecordInputError(`unknown import field ${k}`);
  const inInput = o.expectedNoteSnapshot;
  if (
    args.expectedNoteSnapshot !== undefined &&
    inInput !== undefined &&
    inInput !== args.expectedNoteSnapshot
  )
    throw new TypedRecordInputError(
      "--expected-note-snapshot and the input's expectedNoteSnapshot differ",
    );
  const token = args.expectedNoteSnapshot ?? inInput;
  if (typeof token !== "string")
    throw new TypedRecordInputError(
      "--import-legacy needs the planner's note snapshot (--expected-note-snapshot or expectedNoteSnapshot)",
    );
  if (typeof o.setId !== "string") throw new TypedRecordInputError("setId must be a string");
  const r = importLegacyDecisionChain(db, {
    goal: scopeKey("goal", args.goal, args.workstream),
    setId: o.setId,
    revisions: o.revisions,
    expectedNoteSnapshot: token,
    author: args.author,
  });
  return { records: r.records, replayed: r.replayed };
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
  // The writer's path rule: a remote workspace without MU_DB_PATH has no DB.
  if (opts.dbPath === undefined) refuseRemoteWorkspace();
  const dbPath = opts.dbPath ?? defaultDbPath();
  const segments = { segmentRead: [2, 3], segmentWrite: 3 };
  if (!existsSync(dbPath))
    return { dbPath, schema: null, capture: null, typedRecords: false, ...segments };
  const db = closedWalDb(dbPath) ?? openDb({ path: dbPath, readonly: true });
  try {
    return { dbPath, ...readRecordCapabilities(db), ...segments };
  } finally {
    db.close();
  }
}

/**
 * A WAL-mode DB with no `-wal` file is closed and complete in its main file,
 * but even a read-only SQLite open would create `-wal` and `-shm` beside it
 * (and better-sqlite3 has no `?immutable=1` URI). Read such a file into
 * memory instead, marked rollback-mode (the in-memory VFS has no WAL);
 * anything else (rollback mode, a live WAL) opens in place. A writer that
 * starts mid-read can leave a torn copy: SQLite then reports it corrupt,
 * exit 5, and a retry reads the live WAL. Null: open it normally.
 */
function closedWalDb(dbPath: string): Db | null {
  try {
    // The sidecar sits beside the REAL file: a symlink's own name has none.
    const real = realpathSync(dbPath);
    if (existsSync(`${real}-wal`)) return null;
    const header = Buffer.alloc(20);
    const fd = openSync(real, "r");
    try {
      if (readSync(fd, header, 0, 20, 0) < 20) return null;
    } finally {
      closeSync(fd);
    }
    // Bytes 18/19: file format write/read version, 2 = WAL.
    if (header.toString("latin1", 0, 16) !== "SQLite format 3\0" || header[18] !== 2) return null;
    const image = readFileSync(real);
    image[18] = 1;
    image[19] = 1;
    return new Database(image, { readonly: true });
  } catch (err) {
    // Unreadable here (no permission, a directory): SQLite's own open reports it (exit 5).
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EISDIR" || code === "EPERM") return null;
    throw err;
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
      "Record a decision revision from JSON (setId, parents, candidates, dispositions, evidence, rationale, legacyNote: null); parents name every head (stale: exit 4). --import-legacy: {setId, revisions, expectedNoteSnapshot}, all or nothing",
    )
    .requiredOption("--input <json>", "the decision JSON (`-` reads stdin)")
    .requiredOption("--author <name>", "who decided")
    .option("--import-legacy", "import one set's legacy JOIN chain (migration only)")
    .option(
      "--expected-note-snapshot <token>",
      "with --import-legacy: the goal's note snapshot the plan was made against",
    )
    .option(...WORKSTREAM_OPT)
    .option(...JSON_OPT)
    .action(function (goalId: string) {
      const opts = (this as Command).optsWithGlobals() as WsJson & {
        input: string;
        author: string;
        importLegacy?: boolean;
        expectedNoteSnapshot?: string;
      };
      return handle(async (db) => {
        const ref = await resolveEntityRef(db, goalId, opts, "task");
        const input = opts.input === STDIN_ARG ? await readStdinText("--input") : opts.input;
        if (opts.importLegacy) {
          const r = decisionImportLegacy(db, {
            goal: ref.name,
            workstream: ref.workstream,
            input,
            author: opts.author,
            ...(opts.expectedNoteSnapshot !== undefined
              ? { expectedNoteSnapshot: opts.expectedNoteSnapshot }
              : {}),
          });
          if (opts.json) return emitJson(r);
          const head = r.records.at(-1);
          console.log(
            `${r.replayed ? "replayed" : "imported"} ${r.records.length} legacy revision(s) on ${head?.goal} set ${head?.setId}`,
          );
          return;
        }
        if (opts.expectedNoteSnapshot !== undefined)
          throw new TypedRecordInputError("--expected-note-snapshot needs --import-legacy");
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
