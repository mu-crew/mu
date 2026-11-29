// mu — what the hooks channel knows about one hook-harness pane (spec D3, D4).
//
// The pane's working / blocked / idle state is the harness's own OSC 7501
// record, read through the multiplexer (`paneProgram`); the session, the
// settled-turn count and the last turn's text are the Stop recorder's
// `hook_turns` row (`readTurnRecord`). Nothing here asks murmur. A pane with
// no OSC record reads `undefined`: unknown, never idle.

import { statSync } from "node:fs";

import { type Db, defaultDbPath, openDb } from "../db.js";
import { HARNESS_TABLE, type Harness, harnessOfCli } from "../harnesses.js";
import {
  harnessFromArgs,
  oneShot,
  type ProcessTable,
  readProcessTableCached,
} from "../hook-chain.js";
import { readTurnRecord, sentSinceSpawn, type TurnRecord } from "../hook-record.js";
import { viewPid, vtmuxPaneProgram } from "../jobs/view.js";
import { activeMux } from "../mux/detect.js";
import type { PaneProgram } from "../mux/types.js";
import { sleep } from "../tmux.js";

/** One hook-harness pane: its OSC 7501 record joined with the Stop recorder's turn row. */
export interface HooksPane {
  /**
   * The word for the pane: `working`, `idle`, `blocked` (a permission dialog
   * only), `done`, `error`, or `crashed` (a record whose harness is gone). null:
   * nothing is known. For messages only: the gates read `activity` and
   * `attention`.
   */
  state: string | null;
  /** `running` (working, or a permission dialog open) or `stopped`; null: no record. */
  activity: string | null;
  /** The attention kinds the pane carries (`blocked`, `error`, `done`, `crashed`). */
  attention: string[];
  /** The harness session of the turn record; null: no turn record yet. */
  sessionId: string | null;
  /** Settled turns in that session (`TurnRecord.turns`); null: no turn record yet. */
  runCount: number | null;
  /** When the OSC record last changed (epoch ms), else the turn row's time; null: neither. */
  updatedAt: number | null;
  /** The permission dialog's message (a default when the record has none), when the pane is blocked on one. */
  blocked: string | null;
  /** The `error` record's message (a failed turn), when the pane is in `error`. */
  error: string | null;
  /** When that `error` was reported (epoch ms): the record's own time. */
  errorAt: number | null;
  /**
   * The last settled turn's assistant text (the Stop recorder's `lastText`);
   * null: none in this session. A turn that ended without text leaves the
   * previous turn's text here.
   */
  lastText: string | null;
  /**
   * The settled turn (`runCount`) that wrote `lastText`, the recorder's
   * `lastTextTurn`: equal to `runCount` when the last turn wrote it; null when
   * no settled turn has. Always reported: only a watch's own reads tie a text
   * to its turn when it is absent (a legacy report).
   */
  lastTextRun?: number | null;
}

const children = (table: ProcessTable, pid: number): number[] => {
  const out: number[] = [];
  for (const row of table.values()) if (row.ppid === pid && row.pid !== pid) out.push(row.pid);
  return out;
};

/**
 * Whether the agent's harness is still in the pane's process tree, rooted at the pane's first
 * process, whatever that is (a launcher such as direnv, mise or a script counts as a root, not
 * as the harness). A vtmux record outlives its writer (only `state=clear` removes it), so a
 * crashed harness leaves a stale record of any state, and a paste would reach the shell.
 * Trusts the record (alive) whenever it cannot tell: the agent's harness is unknown (no row,
 * or a cli this build has no harness row for), no `panePid`, a failed probe, or an unreadable
 * process table. The table is read asynchronously and shared for ~2 s, so a poll loop does not
 * pay a `ps` per poll.
 */
async function harnessAlive(
  paneId: string,
  identity: string | null,
  expected: Harness | undefined,
  fresh = false,
): Promise<boolean> {
  if (expected === undefined) return true;
  let pid: number | undefined;
  try {
    pid = await viewPid(paneId, await activeMux(), identity);
  } catch {
    return true;
  }
  if (pid === undefined) return true;
  let table = await readProcessTableCached({ fresh });
  if (table === null) return true;
  // A pane pid newer than the cached table must not be misread as crashed: refresh once.
  if (!fresh && !table.has(pid)) {
    table = await readProcessTableCached({ fresh: true });
    if (table === null) return true;
  }
  const seen = new Set<number>();
  const queue = [pid];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (seen.has(next)) continue;
    seen.add(next);
    const row = table.get(next);
    if (
      row !== undefined &&
      harnessFromArgs(row.args) === expected &&
      !oneShot(expected, row.args)
    ) {
      return true;
    }
    queue.push(...children(table, next));
  }
  return false;
}

/** The harness the agent row on this pane runs, to match its process tree against. */
function expectedAgent(
  db: Db,
  paneId: string,
  identity: string | null,
):
  | {
      harness: Harness | undefined;
      host: string | null;
      name: string;
      workstreamName: string;
      createdAt: string;
    }
  | undefined {
  try {
    const row = db
      .prepare(
        `SELECT a.cli, a.command, a.host, a.name, a.created_at AS createdAt, w.name AS workstreamName
         FROM agents a JOIN workstreams w ON w.id = a.workstream_id WHERE a.pane_id = ?
         AND (a.pane_identity IS NULL OR ? IS NULL OR a.pane_identity = ?) ORDER BY a.id DESC LIMIT 1`,
      )
      .get(paneId, identity, identity) as
      | {
          cli: string;
          command: string | null;
          host: string | null;
          name: string;
          createdAt: string;
          workstreamName: string;
        }
      | undefined;
    if (row === undefined) return undefined;
    return {
      harness: harnessOfCli(row.cli, row.command ?? undefined),
      host: row.host,
      name: row.name,
      workstreamName: row.workstreamName,
      createdAt: row.createdAt,
    };
  } catch {
    return undefined;
  }
}

/** Whether mu has sent this incarnation a prompt that was confirmed; false when the log cannot be read. */
function sentBefore(
  db: Db,
  agent: { name: string; workstreamName: string; createdAt: string },
): boolean {
  try {
    return sentSinceSpawn(db, agent, { confirmed: true });
  } catch {
    return false;
  }
}

/** What the pane's agent row and turn row add to its OSC record in `hooksPaneOf`. */
export interface PaneContext {
  /** The record's harness is gone from the pane (a stale record). */
  crashed?: boolean;
  /**
   * A harness that reports its session only with its first prompt (codex, muse), idle, with no
   * turn row: it reads as "agent row, no session yet" (`activity` null), which the first-prompt
   * path (`awaitsFirstPrompt`) accepts for mu's first send and the gate refuses after it.
   */
  noSessionYet?: boolean;
}

/**
 * Join an OSC 7501 record with the turn row into the pane report (D8): `working` is
 * running; a permission dialog is `blocked` (and still running: the turn is open); any
 * other blocked kind reads as idle and sendable, as `needs_input` always did; `done` and
 * `error` are stopped. `crashed`: the record's harness is gone, so it speaks for nothing.
 *
 * `updatedAt` is the record's own time in its state (`sinceMs`), not the time of the last
 * event: a long turn's `working` record ages, a turn row never stands in for it. null when the
 * multiplexer gives none. `errorAt` is the same time for an `error` record (the instant it
 * entered `error`), the only error time there is.
 */
export function hooksPaneOf(
  program: PaneProgram,
  turn: TurnRecord | undefined,
  ctx: PaneContext = {},
): HooksPane {
  const facts = {
    sessionId: turn?.sessionId ?? null,
    runCount: turn?.turns ?? null,
    lastText: turn?.lastText ?? null,
    lastTextRun: turn === undefined ? null : turn.lastTextTurn,
    updatedAt: program.sinceMs,
  };
  const none = { blocked: null, error: null, errorAt: null };
  if (ctx.crashed === true) {
    return { ...facts, ...none, state: "crashed", activity: "stopped", attention: ["crashed"] };
  }
  const idle = { ...facts, ...none, state: "idle", activity: "stopped", attention: [] };
  switch (program.state) {
    case "working":
      return { ...facts, ...none, state: "working", activity: "running", attention: [] };
    case "blocked":
      if (program.kind !== "permission") return ctx.noSessionYet === true ? noSession(idle) : idle;
      return {
        ...facts,
        ...none,
        state: "blocked",
        activity: "running",
        attention: ["blocked"],
        blocked: program.msg !== null && program.msg !== "" ? program.msg : "a permission dialog",
      };
    case "done":
      return { ...facts, ...none, state: "done", activity: "stopped", attention: ["done"] };
    case "error":
      return {
        ...facts,
        state: "error",
        activity: "stopped",
        attention: ["error"],
        blocked: null,
        error: program.msg ?? "",
        errorAt: program.sinceMs,
      };
    case "idle":
      return ctx.noSessionYet === true ? noSession(idle) : idle;
  }
}

const noSession = (idle: HooksPane): HooksPane => ({ ...idle, state: null, activity: null });

/** A read of one pane: the report, or why there is none (always set when there is none). */
export interface HooksPaneRead {
  pane: HooksPane | undefined;
  /** Why `pane` is undefined: no record, or what could not be read. Undefined when it is not. */
  why: string | undefined;
}

/** What a read with no OSC record says (the pane's harness has not reported, or ended its session). */
export const NO_RECORD = "no OSC 7501 record for the pane";

interface OwnDb {
  path: string;
  db: Db;
  dev: number;
  ino: number;
}

let ownDb: OwnDb | undefined;

const closeQuietly = (db: Db): void => {
  try {
    db.close();
  } catch {
    // best effort
  }
};

/**
 * The DB to read the turn row from: the caller's, else one read-only handle of mu's own,
 * opened once and reused (a poll never opens or writes). The handle remembers the file it
 * opened (device and inode) and reopens when the path now names another file or none: a DB
 * replaced or unlinked under a long watch is never read from the old file. undefined db with
 * the reason in `why` when it cannot be opened.
 */
function turnDb(db: Db | undefined): Db | { why: string } {
  if (db !== undefined) return db;
  try {
    const path = defaultDbPath();
    if (ownDb !== undefined) {
      let same = false;
      if (ownDb.path === path) {
        try {
          const st = statSync(path);
          same = st.dev === ownDb.dev && st.ino === ownDb.ino;
        } catch {
          same = false;
        }
      }
      if (same) return ownDb.db;
      closeQuietly(ownDb.db);
      ownDb = undefined;
    }
    // Stat BEFORE open so a replacement between stat and open fails safe (reopens on next call).
    const st = statSync(path);
    const opened = openDb({ path, readonly: true });
    ownDb = { path, db: opened, dev: st.dev, ino: st.ino };
    return opened;
  } catch (e) {
    ownDb = undefined;
    return {
      why: `mu's database could not be opened (${e instanceof Error ? e.message : String(e)})`,
    };
  }
}

/** Close the shared read-only handle (tests that swap `MU_DB_PATH`). */
export function resetHooksPaneForTests(): void {
  if (ownDb !== undefined) closeQuietly(ownDb.db);
  ownDb = undefined;
}

/**
 * Read one pane: its OSC 7501 record from the multiplexer (on `identity`'s server),
 * the turn row from `db` (else mu's own read-only handle). `pane` undefined: no record (no
 * harness has reported, the status is off, or the pane is gone), or the turn row could not be
 * read: either way unknown, never a known pane with silent nulls, and `why` says which, in
 * the result itself (never state shared between concurrent reads). Never throws.
 */
export async function readHooksPaneResult(
  paneId: string,
  identity?: string | null,
  db?: Db,
  opts: { freshProcessTable?: boolean } = {},
): Promise<HooksPaneRead> {
  const key = identity ?? null;
  let mux: Awaited<ReturnType<typeof activeMux>>;
  let program: PaneProgram | undefined;
  try {
    mux = await activeMux();
    program = await vtmuxPaneProgram(mux, paneId, key);
  } catch (e) {
    return {
      pane: undefined,
      why: `the multiplexer could not be read (${e instanceof Error ? e.message : String(e)})`,
    };
  }
  if (program === undefined) return { pane: undefined, why: NO_RECORD };
  const source = turnDb(db);
  if ("why" in source) return { pane: undefined, why: source.why };
  let turn: TurnRecord | undefined;
  try {
    turn = readTurnRecord(source, { paneId, identity: key });
  } catch (e) {
    return {
      pane: undefined,
      why: `mu's turn record could not be read (${e instanceof Error ? e.message : String(e)})`,
    };
  }
  const agent = expectedAgent(source, paneId, key);
  const expected = agent?.harness;
  // Compute sentBefore BEFORE awaiting harnessAlive so a concurrent DB reopen cannot close `source`.
  const noSessionYet =
    turn === undefined &&
    agent !== undefined &&
    expected !== undefined &&
    HARNESS_TABLE[expected].startupSessionStart === "first-prompt" &&
    sentBefore(source, agent) === false;
  // Rex drops a record whose owner pid is gone (its own filter); vtmux keeps it.
  // Remote workers run ssh locally, so never check the local process tree for a remote harness.
  const crashed =
    mux.name === "tmux" &&
    agent?.host === null &&
    !(await harnessAlive(paneId, key, expected, opts.freshProcessTable === true));
  return { pane: hooksPaneOf(program, turn, { crashed, noSessionYet }), why: undefined };
}

/** {@link readHooksPaneResult}'s pane: undefined when there is none, whatever the reason. */
export async function readHooksPane(
  paneId: string,
  identity?: string | null,
  db?: Db,
): Promise<HooksPane | undefined> {
  return (await readHooksPaneResult(paneId, identity, db)).pane;
}

/** A non-negative integer env value in ms, else `fallback`. */
function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isNaN(parsed) || parsed < 0 ? fallback : parsed;
}

/** How long a paste (or a dialog answer) waits for its hook event: `MU_SEND_ACK_MS`, default 10 s. */
export function sendAckMs(): number {
  return envMs("MU_SEND_ACK_MS", 10_000);
}

/**
 * How long the first paste to a first-prompt harness's pane (codex, muse: no
 * turn row before that prompt) waits for its hook event:
 * `MU_FIRST_SEND_ACK_MS`, default 60 s. A launcher may install plugins before
 * the harness draws and reads the paste, well past `MU_SEND_ACK_MS`.
 */
export function firstSendAckMs(): number {
  return envMs("MU_FIRST_SEND_ACK_MS", 60_000);
}

/**
 * How long after mu's last send a pane with no hook event since is reported
 * (`MU_HOOK_SILENCE_MS`, default 60 s; 0: never): a dialog took the paste
 * (a folder-trust or hooks review screen), or the harness runs no hook.
 */
export function hookSilenceMs(): number {
  return envMs("MU_HOOK_SILENCE_MS", 60_000);
}

/** A `running` pane with no event for this long reads unknown: `MU_STALE_MS`, default 10 min. */
export function staleMs(): number {
  return envMs("MU_STALE_MS", 600_000);
}

/** What the send gate decided. */
export type SendGate =
  | { ok: true }
  | { ok: false; state: "blocked" | "running" | "unknown"; reason: string };

/**
 * The `hooks` send gate (spec D4), on the report's structured fields rather than
 * its word: a permission dialog is answered, never pasted into, whatever else
 * the pane carries; a `running` agent, and a running one with no change for
 * `stale` ms, read as refusals `--force` overrides; so does a pane with no
 * OSC 7501 record (no harness has reported, or it ended its session), and
 * `crashed` (the harness is gone, and a paste would reach whatever runs in the
 * pane now). A stopped agent is sendable, whether it reads `idle`, `done`,
 * `error` or is waiting on a non-permission question.
 */
export function sendGate(
  pane: HooksPane | undefined,
  now: number,
  stale: number,
  why?: string,
): SendGate {
  if (pane === undefined) {
    return { ok: false, state: "unknown", reason: why ?? NO_RECORD };
  }
  if (pane.state === null) {
    return { ok: false, state: "unknown", reason: "no turn record for the pane yet" };
  }
  if (pane.blocked !== null) {
    return { ok: false, state: "blocked", reason: pane.blocked || "a permission dialog" };
  }
  if (pane.attention.includes("crashed")) {
    return { ok: false, state: "unknown", reason: "its harness crashed" };
  }
  switch (pane.activity) {
    case null:
      return { ok: false, state: "unknown", reason: "no turn record for the pane yet" };
    case "running":
      if (pane.updatedAt !== null && now - pane.updatedAt > stale) {
        const s = Math.round((now - pane.updatedAt) / 1000);
        return { ok: false, state: "unknown", reason: `running, with no event for ${s}s` };
      }
      return { ok: false, state: "running", reason: "its harness reports it working" };
    case "stopped":
      return { ok: true };
    default:
      return {
        ok: false,
        state: "unknown",
        reason: `unrecognised pane activity ${pane.activity || "(none)"}`,
      };
  }
}

/** A turn is open: the harness works, or a permission dialog holds it. */
const busy = (p: HooksPane): boolean => p.activity === "running" || p.blocked !== null;

/**
 * True when `after` is busy and `before` was not: a turn started since the
 * baseline, whether or not it has settled. Needs a baseline; a pane already busy
 * at the gate (a forced send) shows no flip, only a turn count rise.
 */
export function busyFlip(before: HooksPane | undefined, after: HooksPane | undefined): boolean {
  return before !== undefined && after !== undefined && !busy(before) && busy(after);
}

/**
 * True when `after` shows a run that `before` did not: a busy flip, the settled
 * turn count rose in the same session, or another session has settled one. A turn
 * that finishes between two polls still confirms (the count rose). With no
 * baseline (the gate's read failed) nothing confirms: an old row's count is no
 * evidence. A baseline with no turn row reads as zero turns, so any settled turn
 * confirms (two can settle before the first poll).
 */
export function runStarted(before: HooksPane | undefined, after: HooksPane | undefined): boolean {
  if (before === undefined || after === undefined) return false;
  if (after.attention.includes("crashed")) return false;
  if (busyFlip(before, after)) return true;
  if (after.runCount === null || after.runCount < 1) return false;
  // A forced send while a turn is already running cannot be confirmed by that running turn's
  // own Stop (+1): require a subsequent settled turn (+2) in the same session, or a new session.
  const needed = busy(before) ? 2 : 1;
  if (before.runCount === null) return after.runCount >= needed;
  if (after.sessionId !== before.sessionId) return true;
  return after.runCount >= before.runCount + needed;
}

/** True when `after` carries an event `before` had not: a newer update, or a changed state. */
export function eventArrived(before: HooksPane | undefined, after: HooksPane | undefined): boolean {
  if (after === undefined) return false;
  if (before === undefined) return after.state !== null;
  if (
    after.state !== before.state ||
    after.activity !== before.activity ||
    after.blocked !== before.blocked ||
    after.sessionId !== before.sessionId ||
    after.runCount !== before.runCount
  ) {
    return true;
  }
  return (
    after.updatedAt !== null && (before.updatedAt === null || after.updatedAt > before.updatedAt)
  );
}

/** Poll cadence of an ack. Each poll is one multiplexer read (and one process table read). */
const ACK_POLL_MS = 250;

/**
 * Read the pane until `done` holds, within `ms`: the pane that satisfied it,
 * or undefined. Bounded by both the clock and the poll count, so a test's
 * no-op sleep ends it too. Never resends anything. `identity` fences a tmux
 * pane to its server; `db` reads the turn row (without it, no turn facts).
 */
export async function pollPane(
  paneId: string,
  ms: number,
  done: (pane: HooksPane | undefined) => boolean,
  identity?: string | null,
  db?: Db,
): Promise<HooksPane | undefined> {
  const deadline = Date.now() + ms;
  const polls = Math.ceil(ms / ACK_POLL_MS) + 1;
  for (let i = 0; i < polls; i++) {
    if (i > 0) await sleep(ACK_POLL_MS);
    const pane = await readHooksPane(paneId, identity, db);
    if (done(pane)) return pane;
    if (Date.now() >= deadline) break;
  }
  return undefined;
}

/**
 * Turns settled in the pane's session: the turn row's count in every state (a
 * running turn has not settled, so it is not in it). A pane with a record but no
 * turn row has settled none: 0, a new session's baseline. undefined: no OSC record.
 */
export function settledRuns(pane: HooksPane): number | undefined {
  if (pane.runCount !== null) return pane.runCount;
  return pane.activity === null ? undefined : 0;
}

/**
 * True when `after` shows a fresh session that `before` did not: another session id, or the
 * same one started over from run 0. A busy flip counts alone only when the baseline has no
 * session to compare (the new session's first turn is all there is): a harness that runs the
 * fresh command as a prompt flips busy in the same session and is not fresh. With no
 * baseline nothing confirms.
 */
export function freshStarted(before: HooksPane | undefined, after: HooksPane | undefined): boolean {
  if (before === undefined || after === undefined) return false;
  if (before.sessionId === null) {
    if (busyFlip(before, after)) return true;
    return after.activity !== null && after.sessionId !== null && after.runCount === 0;
  }
  if (after.activity === null || after.sessionId === null) return false;
  if (after.sessionId !== before.sessionId) return true;
  return after.runCount === 0 && (before.runCount ?? 0) > 0;
}

/**
 * True when `after` shows a run in a session other than `before`'s: what
 * confirms a fresh session's first prompt on a harness whose new session
 * reports itself only with its first settled turn (codex, muse). A busy flip
 * does not confirm it: a harness that ignored the fresh command runs the text
 * in the old session, and that send stays unconfirmed. With no session known before (no turn
 * row yet), nothing is told apart: a turn that ran in the OLD session (the command ignored) would
 * read as another one, so the send stays unconfirmed (`unknown`), never guessed.
 */
export function runInNewSession(
  before: HooksPane | undefined,
  after: HooksPane | undefined,
): boolean {
  if (before === undefined || after === undefined) return false;
  if (before.sessionId === null || after.sessionId === null) return false;
  if (after.runCount === null || after.runCount < 1) return false;
  return after.sessionId !== before.sessionId;
}
