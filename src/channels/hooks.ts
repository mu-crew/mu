// mu — the `hooks` channel: a hook harness's pane on tmux (claude, codex,
// cursor-agent, muse), reached by paste and read from the pane's OSC 7501
// record plus the Stop recorder's turn row (spec D3, D4).
//
// The harness reports working / blocked / idle itself (OSC 7501, read through
// the multiplexer: `readHooksPane`); mu's Stop hook records the session id,
// the settled-turn count (`run_count` below, `hook_turns`) and the last turn's
// text. A send is gated on that report (`blocked` on a permission dialog is
// answered, never pasted into; `running` and `unknown` need `force`, except
// mu's first send since spawn to a codex or muse pane that has an OSC record
// and no turn row yet, which passes while the pane lives), clears the input
// line with the row's clear key (an interrupted claude puts its prompt back in
// the box, and a paste would merge into it), pastes through the backend, and
// is confirmed when the record flips busy or the settled-turn count rises
// within `MU_SEND_ACK_MS`. Otherwise it is `unknown`, reported through
// `onUndelivered`, and never resent: there is no write fence, so at-most-once
// rests on never resending. Neither sign tells mu's paste from the user typing
// in the pane. A steer is refused: a paste lands in the input box, not in the
// running turn. mu's first paste to a codex pane with no turn waits for
// codex's own ready screen first, and a late ack whose text still sits in the
// input line gets the submit key once more, never a second paste
// (./hooks-ready.ts).
//
// Interrupt presses the row's interrupt key (Escape); the harness's own record
// leaves `working` (idle), which confirms the stop within the timeout, else
// AgentAbortTimeoutError. Abort is the interrupt without the text. Fresh pastes
// the row's fresh command like a prompt and, with the text pasted at once
// behind it, is confirmed by a run in a session other than the old one: no
// harness records a new session before its first Stop. Settle is the pane's
// end of a turn: the watch polls the pane until a turn past the baseline has
// stopped, and returns that turn's text (the Stop recorder's last text, never
// a transcript) when the recorder tied it to that turn (`lastTextRun`); a
// dialog ends it as `blocked`, the wait's `input`. No msgId receipts.
//
// A remote worker (`--host`, spec D11) has no recorder or OSC read here yet:
// its reads fail with a reason (./hooks-remote.ts) until the remote design
// lands, so a send gate, an interrupt, a watch and a fresh refuse it, saying why.

import { agentKey, type StateAgentRef } from "../agent-state.js";
import {
  AgentAbortNeedsCtlError,
  AgentAbortTimeoutError,
  AgentAnswerUnsupportedError,
  AgentEmptySendError,
  AgentFreshNeedsCtlError,
  AgentNotBlockedError,
  AgentRestartedError,
  AgentSendGateError,
  AgentSendUnsupportedError,
  AgentSteerUnsupportedError,
} from "../agents/errors.js";
import type { ObservedAgent } from "../agents/observe.js";
import { speaksMuCtl } from "../agents/spawn.js";
import { HARNESS_TABLE, type HarnessRow, harnessOfCli, type ReadyMarks } from "../harnesses.js";
import { isJobGone, type JobGone, jobUp } from "../jobs/kinds.js";
import { paneUp } from "../jobs/pane.js";
import { rowRef } from "../jobs/view.js";
import { say } from "../messages.js";
import type { ActionPaneRef } from "../mux/pane-ref.js";
import { activeMux } from "../mux.js";
import { sleep } from "../tmux.js";
import { composeChannel } from "./compose.js";
import {
  eventArrived,
  firstSendAckMs,
  type HooksPane,
  NO_RECORD,
  pollPane,
  readHooksPane,
  readHooksPaneResult,
  runInNewSession,
  runStarted,
  sendAckMs,
  sendGate,
  settledRuns,
  staleMs,
} from "./hooks-pane.js";
import {
  awaitReadyScreen,
  pasteUnsubmitted,
  type ReadyWait,
  SUBMIT_GRACE_MS,
  SUBMIT_KEY,
} from "./hooks-ready.js";
import type {
  AgentChannel,
  ChannelCaps,
  ChannelImpl,
  ChannelObservation,
  ChannelReading,
  ChannelReadOptions,
  ChannelSendReply,
  ChannelTarget,
  ChannelWatch,
  DeliveryOptions,
  DeliveryTarget,
  InterruptResult,
  RemoteReadResult,
  SendResult,
  SentFacts,
} from "./types.js";

/**
 * The harness row of an agent; undefined for a cli outside the blessed five. A
 * pi on the fallback (spec D15) whose cli key names no harness (`--cli helper
 * --command 'pi-meta …'`) still gets pi's row: its keys and fresh command.
 */
export function rowOf(agent: { cli: string; command?: string | null }): HarnessRow | undefined {
  const harness =
    harnessOfCli(agent.cli, agent.command ?? undefined) ??
    (speaksMuCtl(agent.cli, agent.command ?? "") ? "pi" : undefined);
  return harness === undefined ? undefined : HARNESS_TABLE[harness];
}

/** The key that clears the agent's input line: its harness row's, else none. */
function clearKeyOf(t: DeliveryTarget): string | null {
  return rowOf(t.agent)?.clearInputKey ?? null;
}

/** How long a verb's second remote read may reuse its first (an interrupt's gate, then its send's). */
const REMOTE_REUSE_MS = 5000;

/** A remote worker's node read (refused until u6); undefined for a local agent. */
async function readRemote(t: ChannelTarget, maxAgeMs = 0): Promise<RemoteReadResult | undefined> {
  return t.remote === undefined ? undefined : await t.remote.read({ maxAgeMs });
}

/** The gate's refusal reason for a remote worker whose node could not be read. */
const unread = (r: { reason: string }): string => `its host was not read: ${r.reason}`;

/**
 * True when the pane is a first-prompt harness (codex, muse) waiting for its
 * first prompt: such a harness reports its session only with that prompt, so a
 * worker mu just spawned has an OSC record and no turn row (`readHooksPane`
 * reads it `activity` null, `noSessionYet`). No row alone is not that: a
 * rebuilt DB or a recorder that never fires read the same. So the caller's
 * evidence comes first: mu has sent this incarnation nothing since its spawn
 * (`firstPrompt`, from the ops log). Then the pane must have answered (no
 * dialog, no crash), and still be up: mu runs the harness as the pane's own
 * command, not under a shell, so a harness that exited leaves its pane gone (or
 * dead, for a gate spawn's `retainOnExit` pane), never a prompt a paste could
 * reach. The ack is the record's busy flip, or a first settled turn
 * (`runStarted` with no turn row).
 */
async function awaitsFirstPrompt(
  t: DeliveryTarget,
  pane: HooksPane | undefined,
  noRecord: boolean,
): Promise<boolean> {
  // A first-prompt harness may report nothing at all until its prompt: no record is that too.
  if (pane === undefined ? !noRecord : pane.activity !== null) return false;
  if (pane !== undefined && (pane.blocked !== null || pane.attention.includes("crashed"))) {
    return false;
  }
  if (!firstPromptHarness(t)) return false;
  return (await paneUp(t.agent.paneId, t.agent.paneIdentity)) === true;
}

/** A harness that reports its session, and may report no record at all, until its first prompt (codex, muse). */
function firstPromptHarness(t: DeliveryTarget): boolean {
  const harness = harnessOfCli(t.agent.cli, t.agent.command ?? undefined);
  return harness !== undefined && HARNESS_TABLE[harness].startupSessionStart === "first-prompt";
}

/**
 * The baseline of mu's first prompt to a first-prompt harness's pane that has no record yet: a
 * known absence (zero turns, not busy), unlike a read that failed, so the record the prompt
 * brings (a busy flip, or a first settled turn) confirms it.
 */
const ABSENT_PANE: HooksPane = {
  state: null,
  activity: null,
  attention: [],
  sessionId: null,
  runCount: null,
  updatedAt: null,
  blocked: null,
  error: null,
  errorAt: null,
  lastText: null,
  lastTextRun: null,
};

/**
 * Gate on the pane's state, then clear and paste `text` through the backend
 * (tmux's `pasteToPane`, else a backend's own `sendToPane`). Returns the pane
 * the gate read: the ack's baseline. A remote worker's node is read first
 * (spec D11); a read that fails reads `unknown`, which `force` overrides.
 * `firstPrompt` (a plain send, mu's first since spawn) also passes a
 * first-prompt harness's pane before its first prompt (`awaitsFirstPrompt`)
 * without `force`.
 */
async function gateAndPaste(
  t: DeliveryTarget,
  text: string,
  force: boolean,
  remoteMaxAgeMs = 0,
  firstPrompt = false,
  beforePaste?: (before: HooksPane | undefined) => Promise<void>,
): Promise<HooksPane | undefined> {
  const { name, workstreamName, cli, paneId } = t.agent;
  const remote = await readRemote(t, remoteMaxAgeMs);
  // Never forced: a remote worker has no state read yet, and its local pane is only the ssh client.
  if (remote !== undefined && !remote.ok) {
    throw new AgentSendGateError(name, workstreamName, "unknown", unread(remote));
  }
  const { pane: before, why } = await readHooksPaneResult(paneId, t.agent.paneIdentity, t.db, {
    freshProcessTable: true,
  });
  const gate = sendGate(before, Date.now(), staleMs(), why);
  // A paste into a dialog would answer it with the text, and a paste into a crashed pane
  // reaches the shell: never, --force or not.
  if (!gate.ok && (gate.state === "blocked" || before?.attention.includes("crashed") || !force)) {
    const passes =
      gate.state === "unknown" &&
      firstPrompt &&
      (await awaitsFirstPrompt(t, before, why === NO_RECORD));
    if (!passes) throw new AgentSendGateError(name, workstreamName, gate.state, gate.reason);
  }
  await beforePaste?.(before);
  const mux = await activeMux();
  const ref = rowRef(mux, paneId, t.agent.paneIdentity);
  if (mux.pasteToPane) await mux.pasteToPane(ref, text, { clearKey: clearKeyOf(t) });
  else if (mux.sendToPane) await mux.sendToPane(paneId, text, {});
  else throw new AgentSendUnsupportedError(name, workstreamName, cli);
  const knownAbsent =
    before === undefined && why === NO_RECORD && firstPrompt && firstPromptHarness(t);
  return knownAbsent ? ABSENT_PANE : before;
}

/**
 * True when the paste is the first prompt of a first-prompt harness (codex,
 * muse), so its ack gets `firstSendAckMs`: a launcher may still be starting
 * the harness. mu's own evidence comes first, as for `awaitsFirstPrompt`: the
 * caller sends this incarnation's first prompt (`firstPrompt`), and the pane
 * has an OSC record but no turn row, which such a pane has until that prompt
 * (`startupSessionStart`).
 */
function beforeFirstPrompt(
  t: DeliveryTarget,
  before: HooksPane | undefined,
  firstPrompt: boolean,
): boolean {
  if (!firstPrompt || before === undefined || before.activity !== null) return false;
  const harness = harnessOfCli(t.agent.cli, t.agent.command ?? undefined);
  return harness !== undefined && HARNESS_TABLE[harness].startupSessionStart === "first-prompt";
}

/** Refuse a write fence: this channel has none, and a send never skips one it was asked for. */
function refuseFence(t: DeliveryTarget, opts: DeliveryOptions): void {
  if (opts.ctlGuard?.beforeWrite !== undefined) {
    const { name, workstreamName, cli } = t.agent;
    const why = say("agent.fence_unsupported", name, "hooks");
    throw new AgentSendUnsupportedError(name, workstreamName, cli, why);
  }
}

/** The run count and session a confirming (or, failing that, baseline) pane reports. */
function counts(seen: HooksPane | undefined): Pick<SendResult, "runCount" | "sessionId"> {
  return {
    ...(seen?.runCount != null ? { runCount: seen.runCount } : {}),
    ...(seen?.sessionId != null ? { sessionId: seen.sessionId } : {}),
  };
}

/**
 * The wait's baseline: the turns settled when the gate read the pane (0 for a pane with an
 * OSC record and no turn row yet, a new session's count). None when the gate could not read.
 * The baseline is counted in the session `counts` reports (the confirming pane's): when that
 * is another session than the gate's (a `/new` typed meanwhile, the send's turn settled before
 * the first poll), the old session's count is no baseline for it: it counts from zero.
 */
function runsBefore(
  before: HooksPane | undefined,
  confirmed?: HooksPane,
): Pick<SendResult, "runsBefore"> {
  if (before === undefined) return {};
  const moved = confirmed?.sessionId != null && confirmed.sessionId !== before.sessionId;
  return { runsBefore: moved ? 0 : (before.runCount ?? 0) };
}

/**
 * The ready marks to wait for before mu's first paste to this pane: a
 * first-prompt harness (codex) with known marks, on mu's first prompt since
 * spawn (`firstPrompt`), to a pane with no turn yet (no turn row, or an unreadable record). undefined: paste at once, as before.
 */
function readyMarksBeforeFirst(
  t: DeliveryTarget,
  before: HooksPane | undefined,
  firstPrompt: boolean,
): ReadyMarks | undefined {
  if (!firstPrompt || (before !== undefined && before.activity !== null)) return undefined;
  const harness = harnessOfCli(t.agent.cli, t.agent.command ?? undefined);
  if (harness === undefined) return undefined;
  const row = HARNESS_TABLE[harness];
  return row.startupSessionStart === "first-prompt" ? (row.readyMarks ?? undefined) : undefined;
}

async function send(
  t: DeliveryTarget,
  text: string,
  opts: DeliveryOptions,
  remoteMaxAgeMs = 0,
): Promise<SendResult> {
  const { name, workstreamName, paneId } = t.agent;
  refuseFence(t, opts);
  if (opts.mode === "steer") throw new AgentSteerUnsupportedError(name, workstreamName, "hooks");
  if (text === "") throw new AgentEmptySendError(name, workstreamName, "hooks");
  const first = opts.firstPrompt === true;
  // A launcher wrapper may still be starting a first-prompt harness: a paste
  // then loses its Enter. So the first one waits for the harness's own ready
  // screen, within MU_FIRST_SEND_ACK_MS; the ack gets what is left of it.
  const startedAt = Date.now();
  let readyScreen: ReadyWait | undefined;
  const before = await gateAndPaste(
    t,
    text,
    opts.force === true,
    remoteMaxAgeMs,
    first,
    async (gated) => {
      const marks = readyMarksBeforeFirst(t, gated, first);
      if (marks !== undefined)
        readyScreen = await awaitReadyScreen(paneId, marks, firstSendAckMs(), t.agent.paneIdentity);
    },
  );
  const waited = readyScreen === undefined ? {} : { readyScreen };

  const firstWindow = beforeFirstPrompt(t, before, first);
  const ms = firstWindow
    ? Math.max(sendAckMs(), firstSendAckMs() - (Date.now() - startedAt))
    : sendAckMs();
  const done = (now: HooksPane | undefined): boolean => runStarted(before, now);
  const marks = rowOf(t.agent)?.readyMarks ?? null;
  let acked: HooksPane | undefined;
  let submitRetry = false;
  if (marks === null) {
    acked = await pollPane(paneId, ms, done, t.agent.paneIdentity, t.db);
  } else {
    // A late ack, with the text still in the input line: its Enter was lost.
    // Press the submit key once more, at most once; never paste again.
    const grace = Math.min(SUBMIT_GRACE_MS, ms);
    acked = await pollPane(paneId, grace, done, t.agent.paneIdentity, t.db);
    if (
      acked === undefined &&
      (await pasteUnsubmitted(paneId, marks, text, t.agent.paneIdentity))
    ) {
      const mux = await activeMux();
      try {
        await mux.sendKeys?.(rowRef(mux, paneId, t.agent.paneIdentity), [SUBMIT_KEY]);
        submitRetry = mux.sendKeys !== undefined;
      } catch {
        // best effort: the paste stands, and the ack poll below says what came of it
      }
    }
    if (acked === undefined)
      acked = await pollPane(paneId, ms - grace, done, t.agent.paneIdentity, t.db);
  }
  if (acked === undefined && t.remote !== undefined) {
    // A fast remote turn can finish before the first poll without a busy flip seen locally:
    // pull the remote Stop record once and recheck.
    const synced = await readRemote(t, 0);
    if (synced?.ok) {
      const refreshed = await readHooksPane(paneId, t.agent.paneIdentity, t.db);
      if (done(refreshed)) acked = refreshed;
    }
  }
  if (acked === undefined) {
    opts.onUndelivered?.({
      paneId,
      reason: "unconfirmed",
      message: say("agent.send_unconfirmed", name, ms, submitRetry),
    });
  }
  return {
    transport: "hooks",
    ack: acked === undefined ? "unknown" : "confirmed",
    ...counts(acked ?? before),
    ...runsBefore(before, acked),
    ...waited,
    ...(submitRetry ? { submitRetry: true } : {}),
  };
}

/** What stopping a turn found and did. */
interface Stopped {
  wasBusy: boolean;
  /** Set when a key was pressed: the harness's own record left `working`. */
  stopped?: "confirmed";
}

/** True when `after` shows the turn `before` was running has stopped, by an event since. */
function stoppedSince(before: HooksPane, after: HooksPane | undefined): boolean {
  // A record that left `working` is stopped even with no turn row (activity null): a first-prompt
  // harness's interrupted first turn records no Stop. A crashed harness never confirms an interrupt.
  return (
    after !== undefined &&
    !after.attention.includes("crashed") &&
    (after.activity === "stopped" || after.activity === null) &&
    eventArrived(before, after)
  );
}

/**
 * Stop the agent's running turn (spec D4 `interrupt`). A stopped agent gets
 * no key: the verb is idempotent. A running or blocked one gets the row's
 * interrupt key (Escape; on a dialog it declines it). The harness's own OSC
 * record leaving `working` confirms the stop within `timeoutMs`, else
 * AgentAbortTimeoutError: mu writes nothing of its own (a native record goes idle
 * itself; verified live for codex, not for claude, cursor-agent and muse). A pane that cannot be read is refused
 * (AgentSendGateError, `unknown`).
 */
async function stopTurn(
  t: DeliveryTarget,
  timeoutMs: number,
  onKey?: () => Promise<void>,
): Promise<Stopped> {
  const { name, workstreamName, cli, paneId } = t.agent;
  const remote = await readRemote(t);
  if (remote !== undefined && !remote.ok) {
    throw new AgentSendGateError(name, workstreamName, "unknown", unread(remote));
  }
  const { pane: before, why } = await readHooksPaneResult(paneId, t.agent.paneIdentity, t.db);
  if (before === undefined || (before.activity !== "running" && before.activity !== "stopped")) {
    const gate = sendGate(before, Date.now(), staleMs(), why);
    throw new AgentSendGateError(name, workstreamName, "unknown", gate.ok ? "" : gate.reason);
  }
  if (before.attention.includes("crashed")) {
    throw new AgentSendGateError(name, workstreamName, "unknown", "its harness crashed");
  }
  if (before.activity === "stopped") return { wasBusy: false };
  const mux = await activeMux();
  if (!mux.sendKeys) throw new AgentAbortNeedsCtlError(name, workstreamName, cli);
  const row = rowOf(t.agent);
  await mux.sendKeys(rowRef(mux, paneId, t.agent.paneIdentity), [row?.interruptKey ?? "Escape"]);
  await onKey?.();
  const done = await pollPane(
    paneId,
    timeoutMs,
    (now) => stoppedSince(before, now),
    t.agent.paneIdentity,
    t.db,
  );
  if (done === undefined) throw new AgentAbortTimeoutError(name, workstreamName, timeoutMs);
  return { wasBusy: true, stopped: "confirmed" };
}

/**
 * The run baseline a paste gives a wait (D7): the turns settled before its run,
 * in its session, as the gate read them (`SendResult.runsBefore`; a saved receipt
 * has only `runCount`, which stands unchanged: no `- 1`). A fast turn that
 * already settled is then past the baseline, and the wait finds that turn's own
 * text, never the previous one's.
 * An unconfirmed paste gives none.
 */
export function hooksRunBaseline(
  sent: Pick<SendResult, "ack" | "runCount" | "runsBefore" | "sessionId">,
): Pick<InterruptResult, "runs" | "incarnation"> {
  if (sent.ack === "unknown" || sent.ack === undefined) return {};
  const runs = sent.runsBefore ?? sent.runCount;
  if (runs === undefined) return {};
  return {
    runs,
    ...(sent.sessionId !== undefined ? { incarnation: sent.sessionId } : {}),
  };
}

async function interrupt(
  t: DeliveryTarget,
  text: string,
  opts: { timeoutMs: number },
): Promise<InterruptResult> {
  const { name, workstreamName } = t.agent;
  // Before the key: an empty prompt would stop the turn and then send nothing.
  if (text === "") throw new AgentEmptySendError(name, workstreamName, "hooks");
  const stop = await stopTurn(t, opts.timeoutMs);
  const sent = await send(t, text, {}, REMOTE_REUSE_MS);
  return {
    transport: "hooks",
    wasBusy: stop.wasBusy,
    pending: false,
    ...(stop.stopped !== undefined ? { stopped: stop.stopped } : {}),
    ...hooksRunBaseline(sent),
    ack: sent.ack ?? "unknown",
    ...(sent.runCount !== undefined ? { runCount: sent.runCount } : {}),
    ...(sent.sessionId !== undefined ? { sessionId: sent.sessionId } : {}),
  };
}

/**
 * A new session, then `text` in it (spec D4 `fresh`). The row's fresh command
 * is pasted like a prompt (gated like one; `force` first stops a running
 * turn, as ctl's fresh abandons it). No harness records its new session before
 * its first Stop (the OSC record carries no session, the recorder writes only on
 * Stop), so the command itself shows nothing mu can poll for: the text follows at
 * once, and is confirmed only by a run in a session other than the old one
 * (`runInNewSession`). A fresh command the harness ignored runs the text in the
 * old session, which leaves the send `unknown`, never confirmed. Unverified live:
 * claude's `/clear` may flip busy or not; neither is read.
 */
async function fresh(t: DeliveryTarget, text: string, opts: DeliveryOptions): Promise<SendResult> {
  const { name, workstreamName, cli, paneId } = t.agent;
  refuseFence(t, opts);
  if (opts.mode === "steer") throw new AgentSteerUnsupportedError(name, workstreamName, "hooks");
  if (text === "") throw new AgentEmptySendError(name, workstreamName, "hooks");
  const row = rowOf(t.agent);
  if (row === undefined) throw new AgentFreshNeedsCtlError(name, workstreamName, cli);
  const command = row.freshCommand;
  // D11: a fresh session is confirmed by polling for it, and a remote node is never polled.
  if (t.remote !== undefined) {
    const why = say("agent.fresh_remote", name, workstreamName, command);
    throw new AgentSendUnsupportedError(name, workstreamName, cli, why);
  }
  const ms = sendAckMs();
  if (opts.force === true) {
    const now = await readHooksPane(paneId, t.agent.paneIdentity, t.db);
    if (now?.activity === "running" && now.blocked === null) await stopTurn(t, ms);
  }
  const before = await gateAndPaste(t, command, opts.force === true);
  // The new session may have no agent row yet (it starts on this prompt):
  // that is not a refusal here. A dialog still is.
  await gateAndPaste(t, text, true);
  const acked = await pollPane(
    paneId,
    ms,
    (now) => runInNewSession(before, now),
    t.agent.paneIdentity,
    t.db,
  );
  if (acked === undefined) {
    opts.onUndelivered?.({
      paneId,
      reason: "unconfirmed",
      message: say("agent.fresh_text_unconfirmed", name, command, ms),
    });
  }
  return {
    transport: "hooks",
    ack: acked === undefined ? "unknown" : "confirmed",
    ...counts(acked),
    // A new session counts its own turns from zero.
    ...(acked === undefined ? {} : { runsBefore: 0 }),
  };
}

/** How often a watch reads the pane. Each read is one multiplexer read and one DB read. */
const WATCH_POLL_MS = 1000;
/** Reads in a row that may fail before a watch hands the agent back to polling. */
const WATCH_MISSES = 3;
/**
 * How often a watch asks the multiplexer whether the pane still runs: a vtmux record outlives
 * its writer and a dead pane's record may linger, and a held watch is never polled.
 */
const WATCH_PANE_CHECK_MS = 5000;
/** The cap on a turn's text (bytes) the Stop recorder's source applies; a capped text lost its tail. */
const LAST_TEXT_CAP_BYTES = 64 * 1024;
/**
 * How long a settled turn waits for text that can follow its stop
 * (`textFollowsStop`: cursor-agent's `afterAgentResponse` landed 11-16 ms
 * after `stop` in U0, each hook its own process).
 */
const LATE_TEXT_MS = 3000;

/** Let timers and I/O run between reads, whatever `sleep` is (tests make it a no-op). */
const yieldTurn = (): Promise<void> => new Promise((r) => setImmediate(r));

/** One pane report as an observation, never settled. */
function paneObservation(agent: ObservedAgent, pane: HooksPane): ChannelObservation {
  const runs = settledRuns(pane);
  const status =
    pane.blocked !== null && pane.activity === "running"
      ? "needs_permission"
      : pane.activity === "running"
        ? "busy"
        : pane.activity === "stopped"
          ? "needs_input"
          : "unknown";
  return {
    workstream: agent.workstreamName,
    name: agent.name,
    agentId: agent.incarnation,
    paneId: agent.paneId,
    status,
    source: "osc",
    since: pane.updatedAt,
    // A dialog is the wait's `input` event, as ctl's: `since` (the dialog's event) names it.
    ...(status === "needs_permission"
      ? {
          reason: `permission dialog: ${pane.blocked}`,
          blocked: { kind: "permission", title: pane.blocked ?? "", since: pane.updatedAt ?? 0 },
        }
      : {}),
    ...(runs !== undefined ? { runs } : {}),
    ...(pane.sessionId !== null ? { incarnation: pane.sessionId } : {}),
    settled: false,
  };
}

/**
 * The `error` record the pane carried while the turn past the baseline had not yet ended (its
 * time, `errorAt`): an error still the same at the end belongs to an earlier turn, a later one
 * to this one.
 */
interface Witness {
  errorAt: number | null;
}

const witnessOf = (p: HooksPane): Witness => ({ errorAt: p.error === null ? null : p.errorAt });

/**
 * The settled turn's own text, or undefined when it cannot be told apart from an
 * earlier turn's. The recorder keeps the previous text when a turn ends without
 * one (an interrupt, a failure) and names the turn that wrote it
 * (`lastTextRun`), so the text counts when that turn is the settled one.
 */
function ownText(pane: HooksPane): string | undefined {
  if (pane.lastText === null || pane.lastTextRun === undefined || pane.lastTextRun === null) {
    return undefined;
  }
  return pane.lastTextRun === pane.runCount ? pane.lastText : undefined;
}

/**
 * A turn that ended past the baseline, with its own text (ownText). An error
 * the pane already carried before that turn ended belongs to an earlier one.
 */
function settledObservation(
  agent: ObservedAgent,
  pane: HooksPane,
  witness: Witness | undefined,
  /** False for a failed turn: it settled no Stop, so the text on record is an earlier turn's. */
  withText = true,
): ChannelObservation {
  const text = withText ? ownText(pane) : undefined;
  const error =
    pane.error !== null && (witness === undefined || witness.errorAt !== pane.errorAt)
      ? pane.error
      : undefined;
  return {
    ...paneObservation(agent, pane),
    settled: true,
    ...(text !== undefined ? { lastText: text } : {}),
    ...(text !== undefined && Buffer.byteLength(text) > LAST_TEXT_CAP_BYTES - 4
      ? { lastTextTruncated: true }
      : {}),
    ...(error !== undefined ? { lastError: error } : {}),
  };
}

/** The agent as a watch reports it when the pane says nothing about its turn. */
function lostObservation(
  agent: ObservedAgent,
  reason?: string,
  status: "unknown" | "busy" | JobGone = "unknown",
): ChannelObservation {
  return {
    workstream: agent.workstreamName,
    name: agent.name,
    agentId: agent.incarnation,
    paneId: agent.paneId,
    status,
    source: "osc",
    since: null,
    ...(reason !== undefined ? { reason } : {}),
    settled: false,
  };
}

/**
 * Watch the agent's current or next turn end past `afterRuns` (spec D4
 * `settle`): poll the pane until a turn past it has stopped, a dialog
 * opens (returned unsettled, `needs_permission`), or the pane stops answering
 * (returned `unknown` with the reason: the caller polls), or its pane is gone
 * (dead: a record may outlive its pane, so the multiplexer is asked every few
 * seconds). Without `afterRuns` the baseline is the turns settled now, so a
 * running turn's end counts. A new session (a fresh command) counts its own
 * turns from zero; `inc` pins the session, and another one rejects with
 * AgentRestartedError. undefined: no OSC record for the pane (or mu's database
 * cannot be read), so the caller polls. A remote worker is refused with its
 * read's reason (it has no OSC read here yet), never watched on a local pane
 * that cannot tell its turns. `signal` ends the watch `unknown`, never settled.
 */
async function watchHooks(
  t: ChannelTarget,
  signal: AbortSignal,
  opts: { afterRuns?: number; inc?: string },
): Promise<ChannelWatch | undefined> {
  const { agent, remote } = t;
  if (remote !== undefined) {
    const read = await remote.read();
    if (!read.ok) {
      const refused = lostObservation(agent, unread(read));
      return { initial: refused, settled: Promise.resolve(refused) };
    }
  }
  const first = await readHooksPane(agent.paneId, agent.paneIdentity, t.db);
  if (first === undefined) return undefined;
  return follow(t, signal, opts, first);
}

/**
 * Follow a pane past `afterRuns` from its first read. `opts.afterRuns`, else
 * the turns settled now (0 for a pane with an OSC record and no turn row: a
 * new session's baseline). A turn is past it when its session's settled count
 * exceeds it; in another session than the first read's (a fresh command, or
 * the first Stop of a harness whose session reports with it), when it has
 * settled one.
 */
function follow(
  t: ChannelTarget,
  signal: AbortSignal,
  opts: { afterRuns?: number; inc?: string },
  first: HooksPane,
): ChannelWatch & { afterRuns: number } {
  const { agent } = t;
  const afterRuns = opts.afterRuns ?? settledRuns(first) ?? 0;
  const session = first.sessionId;
  const past = (p: HooksPane): boolean => {
    const runs = settledRuns(p) ?? -1;
    return p.sessionId === session ? runs > afterRuns : runs >= 1;
  };
  // Updated on every read before the turn ends: the error an earlier turn left. An `error`
  // record is this turn's failure from the first read (not an earlier turn's) only when
  // (1) the send is CONFIRMED (`t.sent.ack`) and the baseline is that send's own
  // (`afterRuns === t.sent.runs`: not a stored fence, `--after-runs` or a registered spawn's 0),
  // (2) no turn has settled past the baseline (`!past`: if one did, this send's turn
  // succeeded and a still-visible error is stale, because the Stop recorder and the OSC record
  // are independent writes), and (3) the record is at or after the send's second (the record
  // has the multiplexer's resolution: the send's second counts, and a fresh failure in the same
  // second as an older one carries the same time, so no pre-send witness could tell them apart).
  const sent = t.sent;
  const sentFloor = sent?.at === undefined ? undefined : Math.floor(sent.at / 1000) * 1000;
  const ownBaseline =
    opts.afterRuns !== undefined && sent?.ack === "confirmed" && sent.runs === opts.afterRuns;
  const seeded = (p: HooksPane): Witness =>
    ownBaseline &&
    sentFloor !== undefined &&
    p.error !== null &&
    p.errorAt !== null &&
    p.errorAt >= sentFloor
      ? { errorAt: null }
      : witnessOf(p);
  // A turn already past the baseline at the first read ended well: an error still on the record
  // is an earlier one's (stale), never the settled turn's.
  let witness: Witness | undefined = !past(first) ? seeded(first) : witnessOf(first);
  const row = rowOf(agent);
  const lost = (reason?: string, status: "unknown" | JobGone = "unknown"): ChannelObservation =>
    lostObservation(agent, reason, status);
  const restarted = (actual: string): AgentRestartedError =>
    new AgentRestartedError(agent.name, agent.workstreamName, opts.inc ?? "", actual);
  // With a baseline the turn past it is the pending work: busy until it ends.
  const failedAtFirst =
    first.error !== null && first.errorAt !== null && first.errorAt !== witness?.errorAt;
  const initial: ChannelObservation =
    opts.afterRuns !== undefined && !past(first) && first.blocked === null && !failedAtFirst
      ? { ...paneObservation(agent, first), status: "busy" }
      : paneObservation(agent, first);
  const settled = (async (): Promise<ChannelObservation> => {
    let pane: HooksPane | undefined = first;
    let why: string | undefined;
    let misses = 0;
    let remoteMisses = 0;
    let checkedAt = Date.now();
    for (;;) {
      if (signal.aborted) return lost();
      if (pane === undefined) {
        misses += 1;
        if (misses >= WATCH_MISSES) return lost(why ?? NO_RECORD);
      } else {
        misses = 0;
        if (opts.inc !== undefined && pane.sessionId !== null && pane.sessionId !== opts.inc) {
          throw restarted(pane.sessionId);
        }
        if (pane.attention.includes("crashed") && !past(pane)) {
          return lost("its harness crashed");
        }
        if (pane.blocked !== null && pane.activity === "running") {
          return paneObservation(agent, pane);
        }
        // A failed turn records no Stop: its `error` record, newer than the one the baseline
        // read carried, ends the turn as a Stop does (with the error, and no text of its own).
        const failed =
          pane.error !== null && pane.errorAt !== null && pane.errorAt !== witness?.errorAt;
        if (pane.activity === "stopped" && failed && !past(pane)) {
          return settledObservation(agent, pane, witness, false);
        }
        if (pane.activity === "stopped" && past(pane)) {
          const late =
            row?.textFollowsStop === true && ownText(pane) === undefined
              ? await lateText(t, pane)
              : undefined;
          return settledObservation(agent, late ?? pane, witness);
        }
        // A pane with a record and no turn yet (activity null) is a turn not begun: keep reading.
        if (!past(pane)) witness = witnessOf(pane);
      }
      await sleep(WATCH_POLL_MS);
      await yieldTurn();
      if (signal.aborted) return lost();
      if (Date.now() - checkedAt >= WATCH_PANE_CHECK_MS) {
        checkedAt = Date.now();
        // Gone is dead; a mux that cannot say is not a death.
        const up = await jobUp({
          kind: "pane",
          viewPaneId: agent.paneId,
          ...(agent.paneIdentity !== undefined ? { paneIdentity: agent.paneIdentity } : {}),
        });
        if (isJobGone(up)) return lost("the pane is gone", up);
      }
      // For a remote worker, OSC 7501 arrives over ssh while working (0 execs); once the
      // local pane is no longer working, sync the settled Stop record from the host.
      if (t.remote !== undefined && pane !== undefined && pane.activity !== "running") {
        const synced = await readRemote(t, 1500);
        if (synced !== undefined && !synced.ok) {
          remoteMisses += 1;
          if (remoteMisses >= WATCH_MISSES) return lost(unread(synced));
          continue;
        }
        remoteMisses = 0;
      }
      const read = await readHooksPaneResult(agent.paneId, agent.paneIdentity, t.db);
      pane = read.pane;
      why = read.why;
    }
  })();
  return { initial, afterRuns, settled };
}

/**
 * A settled turn whose text can follow its stop (cursor-agent) and has none
 * of its own yet: read the pane for up to LATE_TEXT_MS until the recorder
 * names this turn as the text's, while that turn is still the last. A turn
 * that ended any other way (an interrupt, a failure) keeps an earlier text
 * and waits out the window. undefined: no text came, or another turn started.
 */
async function lateText(t: ChannelTarget, pane: HooksPane): Promise<HooksPane | undefined> {
  const matches = (p: HooksPane | undefined): boolean =>
    p !== undefined &&
    ownText(p) !== undefined &&
    p.activity === "stopped" &&
    p.sessionId === pane.sessionId &&
    p.runCount === pane.runCount;
  if (t.remote !== undefined) {
    const deadline = Date.now() + LATE_TEXT_MS;
    while (Date.now() < deadline) {
      await t.remote.read({ maxAgeMs: 0, budgetMs: Math.max(1000, deadline - Date.now()) });
      const p = await readHooksPane(t.agent.paneId, t.agent.paneIdentity, t.db);
      if (matches(p)) return p;
      await sleep(Math.min(250, Math.max(0, deadline - Date.now())));
    }
    return undefined;
  }
  return await pollPane(t.agent.paneId, LATE_TEXT_MS, matches, t.agent.paneIdentity, t.db);
}

/** The turn past `afterRuns`, read within `ms` (an ended one is answered at once). */
async function hooksLastRun(
  t: ChannelTarget,
  o: { afterRuns: number; inc?: string; signal?: AbortSignal; ms: number },
): Promise<ChannelObservation | undefined> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), o.ms);
  const onAbort = (): void => stop.abort();
  o.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const watch = await watchHooks(t, stop.signal, {
      afterRuns: o.afterRuns,
      ...(o.inc !== undefined ? { inc: o.inc } : {}),
    });
    return watch === undefined ? undefined : await watch.settled;
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * The channel's own batched state read: each agent's pane, as the gate reads it (the
 * OSC 7501 record joined with the turn row, a dead harness's stale record `unknown`, only a
 * permission dialog blocked), not the shared pane read that knows neither. A pane it
 * cannot read is `unknown` with the reason. `alive` is the job's word (compose).
 */
async function readHooksTurns(
  agents: readonly StateAgentRef[],
  opts: ChannelReadOptions,
): Promise<Map<string, ChannelReading>> {
  const out = new Map<string, ChannelReading>();
  const source: ChannelReading["source"] = "osc";
  await Promise.all(
    agents.map(async (a) => {
      const key = agentKey(a);
      if (opts.livenessOnly?.has(key) === true) {
        out.set(key, {
          state: "unknown",
          source: "none",
          since: null,
          reason: "state read elsewhere",
        });
        return;
      }

      const { pane, why } = await readHooksPaneResult(a.paneId, a.paneIdentity ?? null, opts.db);
      out.set(key, readingOfPane(pane, why, source));
    }),
  );
  return out;
}

function readingOfPane(
  pane: HooksPane | undefined,
  why: string | undefined,
  source: ChannelReading["source"],
): ChannelReading {
  const unknown = (reason: string): ChannelReading => ({
    state: "unknown",
    source,
    since: null,
    reason,
  });
  // No record: the pane may be gone, so its liveness is the view's.
  if (pane === undefined) return { ...unknown(why ?? NO_RECORD), unanswered: true };
  if (pane.attention.includes("crashed")) return unknown("its harness crashed");
  if (pane.activity === null) {
    return unknown("no turn yet: its harness reports a session with its first prompt");
  }
  const state =
    pane.blocked !== null && pane.activity === "running"
      ? "needs_permission"
      : pane.activity === "running"
        ? "busy"
        : "needs_input";
  return { state, source, since: pane.updatedAt };
}

/** The hooks channel's row of the D9 matrix. */
const HOOKS_CAPS: ChannelCaps = {
  fence: "none",
  receipt: "acknowledged",
  steer: "none",
  interrupt: "exact",
  fresh: "in-place",
  answer: true,
  command: true,
  watch: "stream",
  settleText: "tied",
};

/**
 * The run a hooks delivery started: an interrupt carries it as `runs`; a
 * paste gives its confirmed run count's baseline (`hooksRunBaseline`).
 */
function hooksSendRun(sent: SentFacts): ChannelSendReply {
  const reply = {
    channel: "hooks",
    ack: sent.ack === "confirmed" ? "acknowledged" : "none",
  } as const;
  if (sent.runs !== undefined) {
    return {
      ...reply,
      baseline: {
        runs: sent.runs,
        ...(sent.incarnation !== undefined ? { incarnation: sent.incarnation } : {}),
      },
    };
  }
  const b = hooksRunBaseline(sent);
  return b.runs === undefined
    ? reply
    : {
        ...reply,
        baseline: {
          runs: b.runs,
          ...(b.incarnation !== undefined ? { incarnation: b.incarnation } : {}),
        },
      };
}

function describeHooksSend(sent: SendResult, o: { fresh?: boolean }): string {
  const run = sent.runCount !== undefined ? `: run ${sent.runCount}` : "";
  return `via hooks${o.fresh ? ", fresh session" : ""}, confirmed${run}`;
}

function describeHooksInterrupt(r: InterruptResult): string {
  const what = r.wasBusy ? "interrupted a busy run" : "it was idle";
  const run = r.runCount !== undefined ? `: run ${r.runCount}` : "";
  return `via hooks, ${what}, confirmed${run}`;
}

const hooksImpl: ChannelImpl = {
  name: "hooks",
  caps: HOOKS_CAPS,
  fence: HOOKS_CAPS.fence === "sync",
  sendRun: hooksSendRun,
  describeSend: describeHooksSend,
  describeInterrupt: describeHooksInterrupt,
  readTurns: readHooksTurns,
  watch: watchHooks,
  // D4: settled turns and `session_id` stand in for pi's runs and incarnation.
  baseline: async (t) => {
    const remote = await readRemote(t, REMOTE_REUSE_MS);
    if (remote !== undefined && !remote.ok) return undefined;
    const pane = await readHooksPane(t.agent.paneId, t.agent.paneIdentity, t.db);
    const runs = pane === undefined ? undefined : settledRuns(pane);
    if (pane === undefined || runs === undefined) return undefined;
    return { runs, ...(pane.sessionId !== null ? { incarnation: pane.sessionId } : {}) };
  },
  receipt: async (_target, msgId) => ({
    state: "unreachable",
    id: msgId,
    reason: "the hooks channel keeps no msgId receipts: a send is confirmed by its run count",
  }),
  lastRun: hooksLastRun,
  send,
  fresh,
  // The command as typed, gated like a send. A command starts no run, so there is no ack.
  command: async (t, cmd, opts) => {
    const text =
      cmd.instructions !== undefined ? `/${cmd.name} ${cmd.instructions}` : `/${cmd.name}`;
    await gateAndPaste(t, text, opts.force === true);
    return { transport: "hooks" };
  },
  interrupt,
  // D4: the interrupt without the text. A turn that will not stop is closed (`mu agent close`).
  abort: async (t, opts) => {
    const stop = await stopTurn(t, opts.timeoutMs, async () => {
      await opts.onAbort?.({ before: "busy", pending: false });
    });
    if (!stop.wasBusy) {
      return { before: "idle", after: "idle", settled: true, aborted: false, pending: false };
    }
    return {
      before: "busy",
      after: "idle",
      settled: stop.stopped === "confirmed",
      aborted: true,
      pending: false,
      ...(stop.stopped !== undefined ? { stopped: stop.stopped } : {}),
    };
  },
  answer: async (t, keys, opts) => {
    const { name, workstreamName, paneId } = t.agent;
    const remote = await readRemote(t);
    if (remote !== undefined && !remote.ok) {
      throw new AgentSendGateError(name, workstreamName, "unknown", unread(remote));
    }
    const before = await readHooksPane(paneId, t.agent.paneIdentity, t.db);
    const blocked = before !== undefined && before.blocked !== null;
    if (!blocked && opts.force !== true) {
      throw new AgentNotBlockedError(name, workstreamName, before?.state ?? "unknown");
    }
    const mux = await activeMux();
    if (!mux.sendKeys) throw new AgentAnswerUnsupportedError(name, workstreamName, "hooks");
    await typeKeys(mux.sendKeys, rowRef(mux, paneId, t.agent.paneIdentity), keys);
    // D4: confirmed by the next event (the dialog closing, or the turn moving on): the harness's
    // own record changes. mu writes nothing of its own to clear a dialog that stays; an answer
    // that leaves the record unchanged within MU_SEND_ACK_MS is `unknown`.
    const next = await pollPane(
      paneId,
      sendAckMs(),
      (now) => eventArrived(before, now),
      t.agent.paneIdentity,
      t.db,
    );
    return { transport: "hooks", keys, ack: next === undefined ? "unknown" : "confirmed" };
  },
};

export const hooksChannel: AgentChannel = composeChannel(hooksImpl);

/** The tmux key names an answer may use; any other key is typed as text. */
export const ANSWER_KEY_NAMES: readonly string[] = [
  "Enter",
  "Escape",
  "Tab",
  "Space",
  "Up",
  "Down",
  "Left",
  "Right",
];

/** Type each key in order: a named key as a key, anything else as literal text. */
export async function typeKeys(
  sendKeys: NonNullable<Awaited<ReturnType<typeof activeMux>>["sendKeys"]>,
  paneId: ActionPaneRef,
  keys: readonly string[],
): Promise<void> {
  for (const key of keys) {
    if (ANSWER_KEY_NAMES.includes(key)) await sendKeys(paneId, [key]);
    else await sendKeys(paneId, [key], { literal: true });
  }
}
