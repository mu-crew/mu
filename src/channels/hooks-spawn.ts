// mu — the `hooks` side of a task-bound spawn (spec D17): readiness before
// the brief pointer is pasted, and the receipt reconcile after an unknown one.
//
// A hooks worker is launched with no prompt. Its spawn waits for the pane's
// OSC 7501 record (D6: the harness has reported once; claude and cursor-agent
// do at startup), the `hooks` counterpart of pi's ctl `hello`. No harness
// records its session id before its first Stop, so readiness never waits for
// one. codex and muse report only with their first prompt (U0), so for them the
// wait is one read: the baseline. What it read (the session and the settled-turn
// count, both null before a first Stop) is the receipt's baseline: a replay that
// finds a settled turn past it promotes an `unknown` receipt to `sent`, as a
// ctl receipt is promoted by its msgId. Nothing here pastes.
//
// A remote worker (spec D11) has no state read yet (./hooks-remote.ts): its
// readiness reads fail with that reason and the paste's own gate refuses it.
//
// The executor's in-place retry (spec D17) reads here too: a worker whose
// last turn ended in an OSC `error` record, with nothing in the pane since, is
// the hooks counterpart of a pi worker idle on an API error. A reader cannot
// clear a vtmux record, so the retry acknowledges the failure it answers
// (`acknowledgeTurnFailure`) with mu's own mark (the record's time, `hook_acks`)
// before it pastes: a later failure in the pane (a later record time) is raised
// afresh.

import { readErrorAck, writeErrorAck } from "../hook-record.js";
import { sleep } from "../tmux.js";
import { rowOf } from "./hooks.js";
import {
  type HooksPane,
  NO_RECORD,
  pollPane,
  readHooksPane,
  readHooksPaneResult,
  settledRuns,
} from "./hooks-pane.js";
import type { ChannelTarget, DeliveryTarget, RemoteReader } from "./types.js";

/** How long a hooks spawn waits for the pane's OSC record: `MU_SPAWN_ACK_MS`, parsed like `MU_SPAWN_CTL_MS`. */
export function spawnAckMs(): number {
  const raw = process.env.MU_SPAWN_ACK_MS;
  if (raw === undefined) return 30_000;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed < 0) return 30_000;
  return parsed;
}

/** The pane as a hooks spawn read it before its pointer: the receipt's baseline. */
export interface HooksReadiness {
  /** True when the pane has an OSC 7501 record (the harness reported once); D6. */
  ready: boolean;
  /** The harness session the turn row names, or null: none yet (no Stop recorded). */
  sessionId: string | null;
  /** That session's settled turns, or null: no turn row. */
  runCount: number | null;
}

/** D6: readiness is an OSC record existing, never a session id (none exists before a first Stop). */
const hasSession = (p: HooksPane | undefined): boolean => p !== undefined && p.activity !== null;

/** How far apart a remote worker's readiness reads its node: each read is an exec (spec D11). */
const REMOTE_READY_POLL_MS = 5000;

/**
 * A remote worker's readiness: read its node, then the pane, until it has a
 * record or `ms` passed. A node that cannot be read ends it at once: its reads
 * fail with a reason that the paste's gate then reports. Bounded by the clock
 * and the read count, so a test's no-op sleep ends it.
 */
async function awaitRemoteSession(
  t: DeliveryTarget,
  remote: RemoteReader,
  ms: number,
): Promise<HooksPane | undefined> {
  const deadline = Date.now() + ms;
  const reads = Math.ceil(ms / REMOTE_READY_POLL_MS) + 1;
  let last: HooksPane | undefined;
  for (let i = 0; i < reads; i++) {
    if (i > 0) await sleep(REMOTE_READY_POLL_MS);
    if (!(await remote.read()).ok) break;
    last = (await readHooksPane(t.agent.paneId, t.agent.paneIdentity, t.db)) ?? last;
    if (hasSession(last) || Date.now() >= deadline) break;
  }
  return last;
}

/**
 * Wait up to `ms` for the agent's OSC record, where its harness reports at
 * startup; otherwise read the pane once (a remote worker: its node, then the
 * pane). Never throws: a pane that cannot be read reads as no record, which the
 * paste's own gate then judges.
 */
export async function awaitHooksSession(
  t: DeliveryTarget,
  ms: number = spawnAckMs(),
): Promise<HooksReadiness> {
  const atStartup = rowOf(t.agent)?.startupSessionStart !== "first-prompt";
  let last: HooksPane | undefined;
  const pane =
    t.remote !== undefined
      ? await awaitRemoteSession(t, t.remote, atStartup ? ms : 0)
      : ((await pollPane(
          t.agent.paneId,
          atStartup ? ms : 0,
          (p) => {
            last = p ?? last;
            return !atStartup || hasSession(p);
          },
          t.agent.paneIdentity,
          t.db,
        )) ?? last);
  return {
    ready: hasSession(pane),
    sessionId: pane?.sessionId ?? null,
    runCount: pane?.activity === null ? null : (pane?.runCount ?? null),
  };
}

/** What a reconcile found past a hooks receipt's baseline. */
export type HooksRunCheck =
  | {
      state: "ran";
      /** The turns settled before the brief's run: the wait fence. */
      runs: number;
      sessionId: string | null;
    }
  | { state: "none" }
  | { state: "unreachable"; reason: string };

/**
 * Did the agent settle a turn past `baseline` (spec D17)? A settled turn in the
 * baseline's session past its count; with no baseline session (codex and muse
 * report theirs only with their first prompt, and no harness before its first
 * Stop), any settled turn. A turn in another session is not the pointer's (a
 * `/clear` and a prompt typed by hand), so it never promotes. A remote worker's
 * node is read first (spec D11) and refuses with its reason. Never throws.
 */
export async function hooksRunSince(
  t: DeliveryTarget,
  baseline: { sessionId: string | null; runCount: number | null },
): Promise<HooksRunCheck> {
  if (t.remote !== undefined) {
    const r = await t.remote.read({});
    if (!r.ok) return { state: "unreachable", reason: `its host was not read: ${r.reason}` };
  }
  const { pane, why } = await readHooksPaneResult(t.agent.paneId, t.agent.paneIdentity, t.db);
  if (pane === undefined) return { state: "unreachable", reason: why ?? NO_RECORD };
  if (pane.activity === null || pane.runCount === null || pane.runCount < 1) {
    return { state: "none" };
  }
  if (baseline.sessionId === null) return { state: "ran", runs: 0, sessionId: pane.sessionId };
  if (pane.sessionId !== baseline.sessionId) return { state: "none" };
  const runs = baseline.runCount ?? 0;
  if (pane.runCount <= runs) return { state: "none" };
  return { state: "ran", runs, sessionId: pane.sessionId };
}

/** A hooks worker's last turn, ended in an OSC `error` record (spec D17). */
export interface HooksTurnFailure {
  /** The harness session the failed turn ran in; null: none recorded (no Stop yet). */
  sessionId: string | null;
  /**
   * Turns settled in that session: the retry's error run. A failed turn records no Stop
   * (a harness fires a failure hook, not Stop), so it is not in the count.
   */
  runs: number;
  /** The failure's message (`""` when the harness gave none). */
  error: string;
  /** When the `error` record began (its `state_time`): the identity of this failure. */
  errorAt: number;
}

/**
 * The agent's last turn when it ended in an OSC `error` record and nothing has
 * happened in the pane since: stopped, no dialog, and an `error` record newer
 * than the acknowledgement the executor's last retry left
 * ({@link acknowledgeTurnFailure}; the record's own time, `errorAt`, against
 * mu's mark in `hook_acks`). The harness replaces an `error` record itself when
 * it works again, so a turn that ran after it reads as no failure. undefined: no
 * such failure, or the pane cannot be read. Reads the local pane only. Never throws.
 */
export async function hooksTurnFailure(t: ChannelTarget): Promise<HooksTurnFailure | undefined> {
  const pane = await readHooksPane(t.agent.paneId, t.agent.paneIdentity, t.db);
  if (pane === undefined || pane.activity !== "stopped" || pane.blocked !== null) return undefined;
  if (pane.error === null || pane.errorAt === null) return undefined;
  if (errorAcknowledged(t, pane.errorAt)) return undefined;
  const runs = settledRuns(pane);
  if (runs === undefined) return undefined;
  return { sessionId: pane.sessionId, runs, error: pane.error, errorAt: pane.errorAt };
}

const keyOf = (t: ChannelTarget) => ({
  paneId: t.agent.paneId,
  identity: t.agent.paneIdentity ?? null,
});

/** True when mu's mark covers the `error` record stamped `errorAt`. Never throws. */
function errorAcknowledged(t: ChannelTarget, errorAt: number): boolean {
  if (t.db === undefined) return false;
  try {
    const mark = readErrorAck(t.db, keyOf(t));
    return mark !== undefined && mark >= errorAt;
  } catch {
    return false;
  }
}

/**
 * Acknowledge a failed turn before its in-place retry: mu's own mark of the
 * `error` record it answers (`hook_acks`, the record's time), since a reader
 * cannot clear an OSC record. True only when the mark was written and the pane
 * then reads with no unacknowledged failure, stopped with no dialog, so a later
 * failure (a later record time) is seen afresh by {@link hooksTurnFailure}. false:
 * the pane cannot be read, is not stopped on that error any more, or the mark
 * could not be written (no DB): the retry must not go ahead, since every later
 * failure in the pane would read as the old one. Never throws.
 */
export async function acknowledgeTurnFailure(t: ChannelTarget): Promise<boolean> {
  const pane = await readHooksPane(t.agent.paneId, t.agent.paneIdentity, t.db);
  if (pane === undefined || pane.activity !== "stopped" || pane.blocked !== null) return false;
  // The error is already gone (the harness replaced its record): nothing to answer.
  if (pane.error === null || pane.errorAt === null) return true;
  if (t.db === undefined || !writeErrorAck(t.db, keyOf(t), pane.errorAt)) return false;
  return errorAcknowledged(t, pane.errorAt);
}
