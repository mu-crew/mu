// mu — what the hooks channel knows about one hook-harness pane (spec D3, D4).
//
// The pane's working / blocked / idle state is the harness's own OSC 7501
// record, read through the multiplexer (`paneProgram`); the session, the
// settled-turn count and the last turn's text are the Stop recorder's
// `hook_turns` row (`readTurnRecord`). Nothing here asks murmur. A pane with
// no OSC record reads `undefined`: unknown, never idle.

import { type Db, defaultDbPath, openDb } from "../db.js";
import { execFileCapture } from "../exec-file.js";
import { HARNESS_TABLE, type Harness, harnessOfCli } from "../harnesses.js";
import { harnessFromArgs, type ProcessTable, readProcessTableCached } from "../hook-chain.js";
import { readTurnRecord, type TurnRecord } from "../hook-record.js";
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
  /** True except on the legacy test seam: a native record has no unconfirmed `idle?` interrupt. */
  confirmed: boolean;
  /**
   * Set only by `parseHooksPane` (the legacy test seam, which u3b/u5 delete):
   * `runCount` counts submitted prompts, so a running pane's open turn is in it.
   */
  promptCount?: true;
}

export type MurmurPaneRunner = (paneId: string) => Promise<string | null>;

let runnerForTests: MurmurPaneRunner | null = null;

/** mu's own tmux server for a murmur call: the private socket when one is set. */
function serverRoute(): string[] {
  const socket = process.env.MU_TMUX_SOCKET;
  return socket !== undefined && socket.length > 0 ? ["-L", socket] : [];
}

/**
 * TEST SEAM, transitional (u3b replaces it): a runner that answers a pane with
 * a `murmur pane --json` document is parsed as that report and bypasses the
 * OSC read; null (or an answer of null) reads the pane natively. mu never runs
 * `murmur pane`.
 */
export function setMurmurPaneRunnerForTests(run: MurmurPaneRunner | null): void {
  runnerForTests = run;
}

/**
 * Whose event mu writes: `mu`'s own (an interrupt it sent reads `idle?` until
 * the harness speaks), or `harness`, one a remote worker's harness reported on
 * its node that mu relays (`murmur hook mu --by harness`), so the origin pane
 * reads it as the node did.
 */
export type MuEventOrigin = "mu" | "harness";

/** Write one of mu's own events into the pane's inbox; true when murmur took it. */
export type MurmurHookRunner = (
  paneId: string,
  event: Record<string, unknown>,
  opts?: { by?: MuEventOrigin },
) => Promise<boolean>;

let hookRunnerForTests: MurmurHookRunner | null = null;

/**
 * Set once a murmur on PATH refused `--by` (older than it): later relays write
 * without it, as mu's, rather than pay a refused exec each time.
 */
let byRefused = false;

/** True when murmur's `hook mu` refused `--by` as an option it does not know. */
const refusedBy = (r: { exitCode: number | null; stderr: string }): boolean =>
  r.exitCode === 2 && /unknown option.*--by/.test(r.stderr);

const defaultHookRunner: MurmurHookRunner = async (paneId, event, opts = {}) => {
  const base = ["hook", "mu", "--pane", paneId, ...serverRoute()];
  const run = (args: string[]) =>
    execFileCapture("murmur", args, { timeoutMs: 5_000, input: JSON.stringify(event) });
  try {
    if (opts.by === "harness" && !byRefused) {
      const r = await run([...base, "--by", "harness"]);
      // An older murmur refuses the flag before it reads the event: written as
      // mu's below, as before it existed (a relayed interrupt reads `idle?`).
      if (!refusedBy(r)) return r.exitCode === 0;
      byRefused = true;
    }
    return (await run(base)).exitCode === 0;
  } catch {
    return false;
  }
};

/** Forget that murmur refused `--by` (tests swap the murmur on PATH). */
export function resetMurmurFeaturesForTests(): void {
  byRefused = false;
}

/** Replace `murmur hook mu` (tests: a fake harness's inbox). null restores the real one. */
export function setMurmurHookRunnerForTests(run: MurmurHookRunner | null): void {
  hookRunnerForTests = run;
}

/**
 * Record mu's own vocabulary event for a pane through `murmur hook mu --pane`
 * (spec D3); `by: "harness"` relays one a remote worker's harness reported.
 * Best effort: false when murmur is absent or refused it.
 */
export async function writeMuEvent(
  paneId: string,
  event: Record<string, unknown>,
  opts: { by?: MuEventOrigin } = {},
): Promise<boolean> {
  try {
    return await (hookRunnerForTests ?? defaultHookRunner)(paneId, event, opts);
  } catch {
    return false;
  }
}

/** Acknowledge every attention request on a pane (`murmur clear --pane`); true when murmur ran. */
export type MurmurClearRunner = (paneId: string) => Promise<boolean>;

let clearRunnerForTests: MurmurClearRunner | null = null;

const defaultClearRunner: MurmurClearRunner = async (paneId) => {
  // The pane's server named outright (`-L`), as mu's own calls are routed: from
  // outside a private server, `murmur clear` would otherwise find the server
  // from `$TMUX`, else the default one. A murmur older than `clear -L` refuses
  // the option (murmur's clear itself always exits 0), so it is asked again
  // without it, as before.
  const base = ["clear", "--pane", paneId];
  const route = serverRoute();
  try {
    if (route.length > 0) {
      const r = await execFileCapture("murmur", [...base, ...route], { timeoutMs: 5_000 });
      if (r.exitCode === 0) return true;
    }
    return (await execFileCapture("murmur", base, { timeoutMs: 5_000 })).exitCode === 0;
  } catch {
    return false;
  }
};

/** Replace `murmur clear` (tests: a fake harness's attention). null restores the real one. */
export function setMurmurClearRunnerForTests(run: MurmurClearRunner | null): void {
  clearRunnerForTests = run;
}

/**
 * Acknowledge the pane's attention through `murmur clear --pane` on mu's tmux
 * server (the focus hook's own write: attention only, never activity, counts
 * or session).
 * murmur reports nothing back, so a caller that needs it gone reads the pane
 * after. Best effort: false when murmur is absent or failed.
 */
export async function clearPaneAttention(paneId: string): Promise<boolean> {
  try {
    return await (clearRunnerForTests ?? defaultClearRunner)(paneId);
  } catch {
    return false;
  }
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Parse `murmur pane --json`; undefined when it is not a pane report. */
export function parseHooksPane(stdout: string): HooksPane | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (typeof doc !== "object" || doc === null || !("state" in doc)) return undefined;
  const d = doc as { state: unknown; agent?: unknown; attention?: unknown };
  const agent =
    typeof d.agent === "object" && d.agent !== null ? (d.agent as Record<string, unknown>) : null;
  const attention = (Array.isArray(d.attention) ? d.attention : []).filter(
    (a): a is { kind: string; message?: unknown; requested_at?: unknown } =>
      typeof a === "object" && a !== null && typeof (a as { kind?: unknown }).kind === "string",
  );
  const blocked = attention.find((a) => a.kind === "blocked");
  const error = attention.find((a) => a.kind === "error");
  return {
    state: str(d.state),
    // A row without an activity word is still a row: unknown activity, never "no row".
    activity: agent === null ? null : (str(agent.activity) ?? ""),
    attention: attention.map((a) => a.kind),
    sessionId: str(agent?.session_id),
    runCount: num(agent?.run_count),
    updatedAt: num(agent?.updated_at),
    blocked: blocked === undefined ? null : (str(blocked.message) ?? ""),
    error: error === undefined ? null : (str(error.message) ?? ""),
    errorAt: error === undefined ? null : num(error.requested_at),
    lastText: str(agent?.last_text),
    // Absent from an older murmur's report: unknown, never "no turn wrote it".
    ...(agent !== null && "last_text_run" in agent
      ? { lastTextRun: num(agent.last_text_run) }
      : {}),
    confirmed: agent?.confirmed !== false && d.state !== "idle?",
    promptCount: true,
  };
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
): Promise<boolean> {
  if (expected === undefined) return true;
  let pid: number | undefined;
  try {
    pid = await viewPid(paneId, await activeMux(), identity);
  } catch {
    return true;
  }
  if (pid === undefined) return true;
  const table = await readProcessTableCached();
  if (table === null) return true;
  const seen = new Set<number>();
  const queue = [pid];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (seen.has(next)) continue;
    seen.add(next);
    const row = table.get(next);
    if (row !== undefined && harnessFromArgs(row.args) === expected) return true;
    queue.push(...children(table, next));
  }
  return false;
}

/** The harness the agent row on this pane runs, to match its process tree against. */
function expectedHarness(db: Db, paneId: string, identity: string | null): Harness | undefined {
  try {
    const row = db
      .prepare(
        `SELECT cli, command FROM agents WHERE pane_id = ?
         AND (pane_identity IS NULL OR ? IS NULL OR pane_identity = ?) ORDER BY id DESC LIMIT 1`,
      )
      .get(paneId, identity, identity) as { cli: string; command: string | null } | undefined;
    return row === undefined ? undefined : harnessOfCli(row.cli, row.command ?? undefined);
  } catch {
    return undefined;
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
    confirmed: true,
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

/** Why the last `readHooksPane` answered `undefined` for a reason beyond "no record"; else undefined. */
let unreadableWhy: string | undefined;

/** The reason the last read could not be answered (mu's database unreadable), for a refusal's text. */
export function hooksReadFailure(): string | undefined {
  return unreadableWhy;
}

let ownDb: { path: string; db: Db } | undefined;

/**
 * The DB to read the turn row from: the caller's, else one read-only handle of mu's own,
 * opened once and reused (a poll never opens or writes). undefined with the reason in `why`.
 */
function turnDb(db: Db | undefined): Db | { why: string } {
  if (db !== undefined) return db;
  try {
    const path = defaultDbPath();
    if (ownDb?.path === path) return ownDb.db;
    try {
      ownDb?.db.close();
    } catch {
      // best effort
    }
    const opened = openDb({ path, readonly: true });
    ownDb = { path, db: opened };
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
  try {
    ownDb?.db.close();
  } catch {
    // best effort
  }
  ownDb = undefined;
  unreadableWhy = undefined;
}

/**
 * Read one pane: its OSC 7501 record from the multiplexer (on `identity`'s server),
 * the turn row from `db` (else mu's own read-only handle). undefined: no record (no harness
 * has reported, the status is off, or the pane is gone), or the turn row could not be read
 * (`hooksReadFailure` says why): either way unknown, never a known pane with silent nulls.
 * Never throws.
 */
export async function readHooksPane(
  paneId: string,
  identity?: string | null,
  db?: Db,
): Promise<HooksPane | undefined> {
  unreadableWhy = undefined;
  if (runnerForTests !== null) {
    let stdout: string | null;
    try {
      stdout = await runnerForTests(paneId);
    } catch {
      stdout = null;
    }
    if (stdout !== null) return parseHooksPane(stdout);
  }
  const key = identity ?? null;
  let mux: Awaited<ReturnType<typeof activeMux>>;
  let program: PaneProgram | undefined;
  try {
    mux = await activeMux();
    program = await vtmuxPaneProgram(mux, paneId, key);
  } catch {
    return undefined;
  }
  if (program === undefined) return undefined;
  const source = turnDb(db);
  if ("why" in source) {
    unreadableWhy = source.why;
    return undefined;
  }
  let turn: TurnRecord | undefined;
  try {
    turn = readTurnRecord(source, { paneId, identity: key });
  } catch (e) {
    unreadableWhy = `mu's turn record could not be read (${e instanceof Error ? e.message : String(e)})`;
    return undefined;
  }
  const expected = expectedHarness(source, paneId, key);
  // Rex drops a record whose owner pid is gone (its own filter); vtmux keeps it.
  const crashed = mux.name === "tmux" && !(await harnessAlive(paneId, key, expected));
  const noSessionYet =
    turn === undefined &&
    expected !== undefined &&
    HARNESS_TABLE[expected].startupSessionStart === "first-prompt";
  return hooksPaneOf(program, turn, { crashed, noSessionYet });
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
 * murmur row before that prompt) waits for its hook event:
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
export function sendGate(pane: HooksPane | undefined, now: number, stale: number): SendGate {
  if (pane === undefined) {
    return {
      ok: false,
      state: "unknown",
      reason: unreadableWhy ?? "no OSC 7501 record for the pane",
    };
  }
  if (pane.state === null) {
    return { ok: false, state: "unknown", reason: "no row for the pane" };
  }
  if (pane.blocked !== null) {
    return { ok: false, state: "blocked", reason: pane.blocked || "a permission dialog" };
  }
  if (pane.attention.includes("crashed")) {
    return { ok: false, state: "unknown", reason: "its harness crashed" };
  }
  switch (pane.activity) {
    case null:
      return { ok: false, state: "unknown", reason: "no harness row for the pane" };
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
 * evidence. A baseline with no turn row reads as zero turns, so only a first turn
 * (`runCount` 1) confirms.
 */
export function runStarted(before: HooksPane | undefined, after: HooksPane | undefined): boolean {
  if (before === undefined) return false;
  if (busyFlip(before, after)) return true;
  if (after === undefined || after.runCount === null || after.runCount < 1) return false;
  if (before.runCount === null) return after.runCount === 1;
  if (after.sessionId !== before.sessionId) return true;
  return after.runCount > before.runCount;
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
  if (pane.promptCount === true) {
    if (pane.runCount === null || pane.activity === null) return undefined;
    return pane.activity === "running" ? Math.max(0, pane.runCount - 1) : pane.runCount;
  }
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
 * in the old session, and that send stays unconfirmed.
 */
export function runInNewSession(
  before: HooksPane | undefined,
  after: HooksPane | undefined,
): boolean {
  if (before === undefined || after === undefined || after.sessionId === null) return false;
  if (after.runCount === null || after.runCount < 1) return false;
  return after.sessionId !== before.sessionId;
}
