/**
 * mu pi extension, parent side: the `mu_delegate` tool.
 *
 * A delegate is a scratch agent started for one task. The tool spawns it,
 * hands it the task and returns at once. When the delegate's run settles its
 * answer is recorded (`mu delegates finish`: verdict note, report, close) and
 * the parent's settle wait shows it to the model (nudge.ts). The one identity
 * is the call id; the pi message this side sends is only a WAKE, a one-line
 * pointer that starts a turn when pi is idle and nothing else will. Losing or
 * repeating a wake loses or repeats no answer.
 *
 * Everything is the `mu` CLI (spawn / send / wait --json / read / abort /
 * close): the tool only orders the calls and formats the result, so a
 * shell gets the same delegation (VISION § 1, rule 2). With no multiplexer
 * the spawn fails NoMultiplexerError and the call runs as a child pi under
 * `mu delegates run <call-id>` instead (src/delegate-process.ts). The one
 * thing only an extension can do is the callback into the parent
 * conversation, and that is presentation. No extension-only state: the
 * in-flight set below is the list of `mu agent wait` children this pi owns.
 *
 * Separate from the child side (the control-socket server in mu-pi.ts):
 * that one serves a pi mu spawned; this one runs in a pi that is not.
 */
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { qualifiedRefProblem, workstreamNameProblem } from "../src/workstream-scope.js";
import { labelStem, modelCommand, normalizeModel } from "./delegate-args.js";
import {
  type CallInfo,
  callInfoOf,
  callsApi,
  type FinishResult,
  type RecordTarget,
} from "./delegate-calls.js";
import {
  DELEGATE_TIMEOUT_S,
  DELEGATE_WORKSTREAM,
  type DroppedWake,
  delegateMessage,
  droppedNote,
  evidenceLines,
  lastAssistantTextIn,
  type MessageExtras,
  type PaneFate,
  type WaitAgent,
  type WakeAnswer,
  wakeText,
} from "./delegate-format.js";
import { emitDelegatesStatus } from "./delegate-osc.js";
import { clearPendingPaneOption, reportPendingPaneOption } from "./delegate-pane-option.js";
import { type ProcessRun, processFailedText, processStarted } from "./delegate-process-format.js";
import { delegateTraceOn, TRACE_EVENTS, trace, traceFields } from "./delegate-trace.js";
import {
  defaultRunner,
  type MuResult,
  type MuRunner,
  parseEnvelope,
  parseOkEnvelope,
} from "./mu-run.js";
import {
  createT3SubagentsHub,
  deriveT3RunState,
  mapDelegateOutcomeToT3State,
  sanitizeT3Child,
  type T3SubagentChild,
  type T3SubagentRun,
  type T3SubagentState,
  type T3SubagentsHub,
} from "./t3-widgets.js";

export { recordNote } from "../src/delegate-verdict.js";
export { labelStem, modelCommand, normalizeModel } from "./delegate-args.js";
export {
  DELEGATE_TIMEOUT_S,
  DELEGATE_WORKSTREAM,
  type DroppedWake,
  delegateMessage,
  droppedNote,
  formatElapsed,
  lastAssistantTextIn,
  type MessageExtras,
  type PaneFate,
  type WaitAgent,
  type WakeAnswer,
  wakeText,
} from "./delegate-format.js";
export { delegateTraceOn, delegateTracePath } from "./delegate-trace.js";
export {
  defaultRunner,
  type MuResult,
  type MuRunner,
  parseEnvelope,
  parseOkEnvelope,
} from "./mu-run.js";

/** The slice of pi's ExtensionAPI the delegate side uses. */
export interface MuDelegateApi {
  registerTool(tool: DelegateTool): void;
  sendMessage(
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void | Promise<void>;
  on(event: string, handler: (event: unknown, ctx: DelegateCtx) => unknown): unknown;
  /** pi's in-process bus between extensions. */
  events: { emit(channel: string, data: unknown): void };
}

/** The slice of pi's ExtensionContext the delegate side uses. */
export interface DelegateCtx {
  mode?: string;
  sessionManager?: { getSessionId?(): string };
  hasUI?: boolean;
  cwd?: string;
  isIdle?(): boolean;
  hasPendingMessages?(): boolean;
  ui?: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    /** Raw terminal input, non-consuming here (the settle wait's Esc). */
    onTerminalInput?(handler: (data: string) => undefined): () => void;
    /** Status slot (Pi TUI status bar and RPC hosts like t3code's activity banner). */
    setStatus?(key: string, text: string | undefined): void;
    /** Widget slot (used in RPC mode for hosts like t3code's subagent & todo cards). */
    setWidget?(key: string, lines: string[] | undefined): void;
  };
}

type ToolResult = { content: { type: "text"; text: string }[]; details: unknown };

export interface DelegateTool {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  parameters: object;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: DelegateCtx,
  ): Promise<ToolResult>;
}

export const DELEGATE_TOOL = "mu_delegate";
export const DELEGATE_CANCEL_TOOL = "mu_delegate_cancel";
export const DELEGATE_REISSUE_TOOL = "mu_delegate_reissue";
export const DELEGATE_MESSAGE_TYPE = "mu-delegate";
export const DELEGATE_STATUS_KEY = "mu-delegates";
/**
 * murmur's channel for outstanding background work, as
 * `{ source, count }`. murmur shows the count on this agent's card,
 * renders a stopped agent with work out as `waiting`, and holds back
 * `done` until it is zero: a parent that ended its turn to wait on
 * delegates has not finished. A string, not an import: neither side
 * depends on the other, and with no murmur loaded nobody listens.
 */
export const PENDING_CHANNEL = "murmur:pending";

/** Default cap on delegates in flight from one pi session. */
export const DELEGATE_MAX_DEFAULT = 16;
/** The queue holds this many caps' worth of calls waiting for a slot. A
 *  fan-out (refuters per finding, checkers per claim) issues several
 *  caps' worth in one turn; past this, the model is refused. */
export const DELEGATE_QUEUE_FACTOR = 4;

/** `MU_DELEGATE_MAX`: a positive integer, else the default. */
export function delegateMax(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MU_DELEGATE_MAX);
  return Number.isInteger(n) && n > 0 ? n : DELEGATE_MAX_DEFAULT;
}
const W = DELEGATE_WORKSTREAM;
/** Why a call this runtime never started is refused: shutdown came first. */
const SESSION_ENDED = "its session ended before it started";

/** Registration guards: an unmanaged pi, or an orchestrator `mu orchestrate`
 *  started (`MU_ORCHESTRATOR=1`), not switched off. A worker or a delegate is
 *  managed and never an orchestrator: spawn builds every pane's env, and the
 *  child pi of a mux-free delegate has the variable removed. No mux needed:
 *  without one a delegate runs as a child pi process (`mu delegates run`). */
export function delegateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MU_MANAGED_AGENT && env.MU_ORCHESTRATOR !== "1") return false; // no helper-spawns-helper
  return env.MU_DELEGATE !== "0";
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Which agent a delegate spawned as: the registry incarnation and pane the
 *  spawn reported. A close acts on that one only, never on a replacement
 *  that took the name since. */
export type DelegateIdentity = { paneId: string; incarnation: number };

/**
 * One delegate this pi waits on. `cancelling` is set while a cancel's abort
 * is in flight: the abort itself settles the run, so a wait resolving then
 * is parked in `parked` instead of delivered, and delivered after all if
 * the abort fails.
 */
type Inflight = {
  abort: AbortController;
  call: CallInfo;
  /** The delegate's pi session file, reported by the spawn's send. */
  sessionFile?: string;
  /** What it spawned as; closing is bound to it. */
  identity?: DelegateIdentity;
  cancelling: boolean;
  parked?: () => Promise<void>;
  /** Mux-free: the `mu delegates run` of a child pi, no pane. Aborting
   *  `abort` SIGTERMs it, which cancels the call durably before it exits. */
  process?: Promise<MuResult>;
};

/** A call past the cap, waiting for a slot. Its delegate name is picked
 *  at spawn, so the queue also hands out a handle (`queued-3`); the call
 *  id works as well. `registered` settles once its row is durable. */
type Queued = {
  handle: string;
  call: CallInfo;
  ctx: DelegateCtx | undefined;
  /** Settles once the call's row is durable. */
  registered: Promise<unknown>;
};

/** Process-global callId → T3 runId map so /reload re-adopts running delegates under the same T3 run ID. */
const T3_RUN_IDS = Symbol.for("mu.pi.t3RunIds");
function t3RunIds(): Map<string, string> {
  const g = globalThis as { [T3_RUN_IDS]?: Map<string, string> };
  g[T3_RUN_IDS] ??= new Map();
  return g[T3_RUN_IDS];
}

/** The pi session id of a ctx whose sessionManager exposes it (a stale ctx throws). */
function piSessionId(ctx: DelegateCtx | undefined): string | undefined {
  try {
    const sm = (ctx as { sessionManager?: { getSessionId?: () => string } } | undefined)
      ?.sessionManager;
    return sm?.getSessionId?.();
  } catch {
    return undefined;
  }
}

/** What the rest of the extension may ask the delegate side. */
export interface DelegateHandle {
  /** A wake is being delivered or waits in pi's follow-up queue: its own turn
   *  runs the settle wait. pi's hasPendingMessages() does not count custom
   *  follow-ups, so this is the only signal. */
  answerPending(): boolean;
  /** The settle showed these answers (call ids), or found nothing owed by a wait
   *  started at epoch ms `before`: no wake is owed for them. */
  delivered(shown: readonly string[] | { before: number }): void;
}

export function registerDelegate(
  pi: MuDelegateApi,
  run: MuRunner = defaultRunner(),
  subagentsHub: T3SubagentsHub = createT3SubagentsHub(),
): DelegateHandle {
  if (!delegateEnabled()) return { answerPending: () => false, delivered: () => {} };
  if (delegateTraceOn())
    for (const ev of TRACE_EVENTS)
      pi.on(ev, (e, ctx) => {
        trace(ev, traceFields(e, ctx));
      });
  /** pi.sendMessage, traced: the call, its options, and how it returned. */
  const send = (
    message: Parameters<MuDelegateApi["sendMessage"]>[0],
    options: Parameters<MuDelegateApi["sendMessage"]>[1],
    why: string,
  ): void | Promise<void> => {
    const d = message.details as { wake?: unknown; calls?: unknown } | undefined;
    const a = typeof d?.wake === "number" ? arriving.get(d.wake) : undefined;
    if (a && options) {
      options = { ...options };
      a.message = message;
      a.opts = [...(a.opts ?? []), options];
    }
    const at = { why, wake: d?.wake, calls: d?.calls, ...options };
    trace("sendMessage", { ...at, arriving: arriving.size });
    try {
      const r = pi.sendMessage(message, options);
      trace("sendMessage.returned", { ...at, async: r !== undefined });
      return r;
    } catch (e) {
      trace("sendMessage.threw", { ...at, error: String(e) });
      throw e;
    }
  };
  const inflight = new Map<string, Inflight>();
  /** Calls past the cap check whose delegate is not yet in `inflight`. */
  let starting = 0;
  /** Calls past the cap, FIFO, at most `DELEGATE_QUEUE_FACTOR * delegateMax()` long. */
  const queue: Queued[] = [];
  let queueSeq = 0;
  /** Answers recorded here that no settle has shown yet, by call id. `woken`: a
   *  wake carried its pointer into the conversation (no second wake; an
   *  interrupt clears it). `noted`: an interrupt's note named it. */
  const owed = new Map<string, WakeAnswer & { at: number; noted?: boolean; woken?: boolean }>();
  /** What a settle acked (`delivered`) in this runtime: the calls it showed, and the latest
   *  start of a wait that found nothing owed. A settle may consume an answer between its
   *  durable finish and its `owed` entry (the pane close runs between): it is not owed then. */
  const shownCalls = new Set<string>();
  let drainedBefore = 0;
  const settledAlready = (callId: string, finishedAt: number) =>
    shownCalls.has(callId) || finishedAt < drainedBefore;
  /** The settle wait (extension/nudge.ts) delivers the reports and acks them through
   *  `delivered`; without it (MU_NUDGE=0) a wake entering the conversation is the delivery. */
  const settleAcks = () => process.env.MU_NUDGE !== "0";
  /** Wakes that have not entered the conversation: being delivered, or queued
   *  behind a running turn. Keyed by a per-wake id carried in the message's
   *  details, cleared on its message_start. `sent`: pi.sendMessage returned (pi
   *  accepted it, which says nothing about where it sits). */
  const arriving = new Map<
    number,
    {
      sent: boolean;
      calls: string[];
      /** The wake as sent, to send again if pi's queue loses it. */
      message?: Parameters<MuDelegateApi["sendMessage"]>[0];
      /** Sent again after pi lost it; one more loss drops it. */
      resent?: boolean;
      /** Every options object handed to pi for it: pi reads one lazily when it
       *  runs a send it deferred, so a dropped wake is defused through them. */
      opts?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" }[];
    }
  >();
  let wakeSeq = 0;
  /** A pi run is active (agent_start .. agent_settled): its settle will look. */
  let busy = false;
  let settleCheck: ReturnType<typeof setImmediate> | undefined;
  let closed = false;
  let lastPending = 0;
  let lastOwedCount = 0;
  let lastStatusText: string | undefined;
  let uiSetStatus: ((key: string, text: string | undefined) => void) | undefined;
  const t3Nonce = randomBytes(3).toString("hex");
  let t3TurnSeq = 0;
  let t3RunSeq = 0;
  const t3Children = new Map<
    string,
    { runId: string; group: string; turnSeq: number; child: T3SubagentChild; terminal: boolean }
  >();
  const emitT3Subagents = () => {
    if (closed || t3Children.size === 0) {
      subagentsHub.setSourceRuns("delegates", []);
      return;
    }
    const grouped = new Map<string, T3SubagentChild[]>();
    for (const entry of t3Children.values()) {
      const list = grouped.get(entry.runId);
      if (list) list.push(entry.child);
      else grouped.set(entry.runId, [entry.child]);
    }
    const runs: T3SubagentRun[] = [...grouped.entries()].map(([id, children]) => ({
      id,
      state: deriveT3RunState(children),
      children,
    }));
    subagentsHub.setSourceRuns("delegates", runs);
  };
  const pruneSettledT3Runs = (keepRunId: string) => {
    const activeRuns = new Set<string>([keepRunId]);
    for (const entry of t3Children.values()) {
      if (!entry.terminal) activeRuns.add(entry.runId);
    }
    for (const [id, entry] of t3Children) {
      if (!activeRuns.has(entry.runId)) t3Children.delete(id);
    }
  };
  const resolveT3RunId = (call: CallInfo, group: string): string => {
    const existing = t3Children.get(call.callId);
    if (existing) return existing.runId;
    const saved = t3RunIds().get(call.callId);
    if (saved) return saved;
    // Join an active (non-settled) run for the same wave/group in the same turn.
    for (const entry of t3Children.values()) {
      if (!entry.terminal && entry.group === group && entry.turnSeq === t3TurnSeq) {
        return entry.runId;
      }
    }
    return `${group}:${t3Nonce}-t${t3TurnSeq}-r${++t3RunSeq}`;
  };
  const rememberT3RunId = (callId: string, runId: string) => {
    const ids = t3RunIds();
    ids.set(callId, runId);
    while (ids.size > 256) {
      const oldest = ids.keys().next().value;
      if (oldest === undefined) break;
      ids.delete(oldest);
    }
  };
  const reportT3 = (
    call: CallInfo,
    agent: string,
    state: T3SubagentState,
    extra: { sessionFile?: string; result?: string; terminal?: boolean } = {},
  ) => {
    const existing = t3Children.get(call.callId);
    const group = call.wave ?? "mu-batch";
    const runId = resolveT3RunId(call, group);
    rememberT3RunId(call.callId, runId);
    const terminal = extra.terminal === true;
    if (!terminal) pruneSettledT3Runs(runId);
    const sessionFile = extra.sessionFile ?? existing?.child.sessionFile;
    const child = sanitizeT3Child({
      id: call.callId,
      agent,
      state,
      ...(call.request.model ? { model: call.request.model } : {}),
      prompt: call.request.text,
      ...(sessionFile ? { sessionFile } : {}),
      ...(extra.result ? { result: extra.result } : {}),
    });
    t3Children.set(call.callId, {
      runId,
      group,
      turnSeq: existing?.turnSeq ?? t3TurnSeq,
      child,
      terminal,
    });
    emitT3Subagents();
  };
  const removeT3Child = (callId: string) => {
    if (!t3Children.delete(callId)) return;
    emitT3Subagents();
  };
  const bindStatus = (ctx: DelegateCtx | undefined) => {
    if (typeof ctx?.ui?.setStatus === "function") {
      uiSetStatus = ctx.ui.setStatus.bind(ctx.ui);
    }
    subagentsHub.bind(ctx);
  };
  const formatStatusText = (): string | undefined => {
    const active = inflight.size + starting;
    const queued = queue.length;
    if (active === 0 && queued === 0) return undefined;
    const parts: string[] = [];
    if (active > 0) {
      const names = [...inflight.keys()].map((k) => k.slice(k.indexOf("/") + 1));
      const shown = names.slice(0, 4);
      const extra = names.length > shown.length ? `, +${names.length - shown.length}` : "";
      const noun = active === 1 ? "delegate" : "delegates";
      parts.push(
        shown.length > 0
          ? `${active} ${noun} (${shown.join(", ")}${extra})`
          : `${active} ${noun} starting`,
      );
    }
    if (queued > 0) parts.push(`${queued} queued`);
    return `mu: ${parts.join(" + ")}`;
  };
  /** Calls between their run's end and `owed` (being recorded): still owed here. */
  const recording = new Set<string>();
  /** Running, starting and queued: every delegate whose answer is still
   *  to come back here. Failed panes have answered, so they do not count.
   *  `@mu_pending` also counts the answers still owed to the transcript. */
  const reportPending = () => {
    const count = inflight.size + starting + queue.length;
    const owedCount = count + new Set([...recording, ...owed.keys()]).size;
    // tmux: the count as `@mu_pending` on this pane; shutdown unsets it once.
    if (owedCount !== lastOwedCount) {
      lastOwedCount = owedCount;
      if (!closed) void reportPendingPaneOption(owedCount);
    }
    const statusText = closed ? undefined : formatStatusText();
    if (statusText !== lastStatusText) {
      lastStatusText = statusText;
      try {
        uiSetStatus?.(DELEGATE_STATUS_KEY, statusText);
      } catch {
        // a UI fault must not cost a delegate its answer
      }
    }
    if (count === lastPending) return;
    lastPending = count;
    emitDelegatesStatus(count);
    try {
      pi.events.emit(PENDING_CHANNEL, { source: DELEGATE_TOOL, count });
    } catch {
      // a listener's fault must not cost a delegate its answer
    }
  };
  /** Wake pi for every owed answer no wake covers yet: ONE message, a pointer per
   *  answer; its turn's settle delivers the reports. */
  const wake = (why: string) => {
    const covered = new Set([...arriving.values()].flatMap((a) => a.calls));
    const due = [...owed.values()].filter((a) => !covered.has(a.callId) && !a.woken);
    if (due.length === 0 || closed) return;
    const id = ++wakeSeq;
    const ids = due.map((a) => a.callId);
    arriving.set(id, { sent: false, calls: ids });
    void Promise.resolve(
      send(
        {
          customType: DELEGATE_MESSAGE_TYPE,
          content: wakeText(due),
          display: true,
          details: { wake: id, calls: ids },
        },
        { deliverAs: "followUp", triggerTurn: true },
        why,
      ),
    ).then(
      () => {
        const a = arriving.get(id);
        if (a) a.sent = true;
      },
      () => arriving.delete(id), // nothing will arrive; the next settle looks again
    );
  };
  let wakeSoon: ReturnType<typeof setImmediate> | undefined;
  /** An answer recorded while pi is idle: nothing will settle and show it, so
   *  wake now (batched: answers recorded in one tick share one wake). */
  const wakeIfIdle = () => {
    if (wakeSoon !== undefined) return;
    wakeSoon = setImmediate(() => {
      wakeSoon = undefined;
      if (!busy) wake("wake");
    });
  };
  const calls = callsApi(run);
  /** Per runtime: two reloads of one session never reuse a call id. */
  const token = randomBytes(3).toString("hex");
  let callSeq = 0;
  const inflightKey = (ws: string, name: string) => `${ws}/${name}`;
  /** Drop a delegate from the in-flight set, start the next queued call
   *  into the freed slot. */
  const forget = (key: string) => {
    inflight.delete(key);
    drain();
    reportPending();
  };
  /** A start that failed after its tool call returned, said as a follow-up. */
  const startFailed = (handle: string, e: unknown, what = "Queued delegate") =>
    void Promise.resolve(
      send(
        {
          customType: DELEGATE_MESSAGE_TYPE,
          content: `${what} ${handle} could not start: ${e instanceof Error ? e.message : String(e)}`,
          display: true,
          details: { name: handle, workstream: W, outcome: null, closed: false },
        },
        { deliverAs: "followUp", triggerTurn: true },
        "start-failed",
      ),
    ).catch(() => {});
  /** Start queued calls while there is a free slot. A queued call's tool
   *  call has already returned, so a failed start becomes a follow-up. */
  function drain(): void {
    while (queue.length > 0 && inflight.size + starting < delegateMax()) {
      const q = queue.shift();
      if (!q) break;
      starting++; // held until start() takes over the slot
      void q.registered
        .then(async () => {
          if (closed) {
            // Shut down while it waited for its row: shutdown no longer sees it (it left the
            // queue), so park it as refused here, as shutdown parks the queued ones.
            starting--;
            reportPending();
            await calls
              .mark(q.call.callId, "refused", { error: SESSION_ENDED })
              .catch((e: unknown) =>
                trace("mark.refused.failed", { call: q.call.callId, error: errText(e) }),
              );
            return;
          }
          try {
            await calls.mark(q.call.callId, "starting");
          } catch (e) {
            starting--; // start() never ran: its finally would have freed the slot
            reportPending();
            throw e;
          }
          return start(q.call, undefined, q.ctx, q.handle);
        })
        .then(
          () => {},
          (e: unknown) => {
            if (closed) return; // nobody to tell: the start recorded the call refused
            reportT3(q.call, q.call.request.label || q.handle, "failed", {
              result: errText(e),
              terminal: true,
            });
            startFailed(q.handle, e);
            drain();
          },
        );
    }
  }

  const mu = run;
  // mu prints ONE envelope: `{ok:true,data,next}` or `{ok:false,error,message,
  // next,exit,data?}`. A success yields its `data`; a failure yields its
  // partial `data` (a spawn whose --send failed) plus `error` and `message`.
  const json = (r: MuResult): Record<string, unknown> | undefined => parseEnvelope(r.stdout);
  /** One line on why a call failed: the envelope's message, else the raw text. */
  const why = (r: MuResult): string => {
    const m = json(r)?.message;
    return (typeof m === "string" ? m : r.stderr || r.stdout).trim();
  };
  const failure = (what: string, r: MuResult) =>
    new Error(`${what} failed (exit ${r.code}): ${why(r)}`);
  /** The words for a failed `mu delegates` write. */
  const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

  /**
   * Close a delegate's pane, bound to the agent it spawned as. `agent close`
   * only previews until it gets `--if <revision>`, so: preview, check that
   * the preview is a success envelope for THIS pane and incarnation with a
   * safe-integer revision, then apply once with that revision. Anything
   * else (no identity, a failed or malformed preview, another incarnation
   * under the name, a stale revision) keeps the pane and says why. It never
   * previews again and never retries onto a replacement.
   */
  async function closeDelegate(
    name: string,
    id: DelegateIdentity | undefined,
    W: string,
  ): Promise<PaneFate> {
    if (id === undefined) return { closed: false, why: "its spawn did not report an identity" };
    const p = await mu(["agent", "close", name, "-w", W, "--json"]);
    const d = p.code === 0 ? parseOkEnvelope(p.stdout) : undefined;
    if (d === undefined) return { closed: false, why: `close preview failed: ${why(p)}` };
    if (d.kind === "none") return { closed: false, why: "it is no longer registered" };
    if (d.kind !== "agent" || d.id !== id.incarnation || d.pane_id !== id.paneId)
      return { closed: false, why: "the name now belongs to another agent" };
    if (!Number.isSafeInteger(d.revision))
      return { closed: false, why: "close preview had no revision" };
    const c = await mu(["agent", "close", name, "-w", W, "--if", String(d.revision), "--json"]);
    return c.code === 0 ? { closed: true } : { closed: false, why: `close refused: ${why(c)}` };
  }

  /** A spawn that failed. `unsent`: nothing was written to a pane, so the call
   *  stays reissuable (refused). `kept`: a pane may be running; it is evidence. */
  class SpawnFail extends Error {
    constructor(
      message: string,
      readonly kind: "unsent" | "kept" | "unknown" | "aborted" | "refused" | "nomux",
    ) {
      super(message);
    }
  }

  /**
   * Spawn the delegate bound to its task and send it the prompt in ONE mu call
   * (`spawn --next-free --task <delegate task> --attempt <task> --send`): mu
   * picks the free name under its spawn lock, claims the task for the new
   * agent and journals the delivery, so a replay never sends twice. Returns
   * the name and the send's `runs`, the exact wait baseline.
   */
  async function spawn(
    call: CallInfo,
    text: string,
    cwd: string | undefined,
    signal?: AbortSignal,
  ): Promise<{
    name: string;
    runs: number;
    attach?: string;
    workspace?: string;
    sessionFile?: string;
    identity?: DelegateIdentity;
  }> {
    if (signal?.aborted) throw new SpawnFail("cancelled before it spawned", "aborted");
    const ws = call.workstream;
    const req = call.request;
    const stem = labelStem(req.label);
    // A label names the delegate (delegate-review, then delegate-review-2);
    // without one it is numbered (delegate-1, delegate-2).
    const base = stem ? `delegate-${stem}` : "delegate-1";
    const args = [
      "agent",
      "spawn",
      base,
      "-w",
      ws,
      "--next-free",
      "--task",
      call.task,
      "--attempt",
      call.task,
      "--send",
      text,
      "--json",
    ];
    // With mule or workspace, cwd names the repo the worktree is made from (--root).
    // When cwd is given with mule, it names a remote repo that may have no local clone: resolve HEAD remotely.
    if (req.mule)
      args.push(
        "--mule",
        req.mule,
        ...(req.cwd ? ["--root", req.cwd, "--from-remote", "HEAD"] : []),
      );
    else if (req.workspace === true)
      args.push("--worktree", ...(req.cwd ? ["--root", req.cwd] : []));
    else if (cwd) args.push("--cwd", cwd);
    const cli = req.cli ? req.cli : undefined;
    if (cli) args.push("--cli", cli);
    if (req.model) args.push("--command", modelCommand(cli ?? "pi", req.model));
    // An abort SIGTERMs the spawn, which rolls itself back; the runner returns once it exited.
    const r = await mu(args, signal);
    const out = json(r);
    // A replay whose agent is gone: the call's one attempt (--attempt <its task>) is over, and
    // every reissue would replay the same receipt. End the call: `unknown` when its prompt may
    // have landed (nothing will answer it now), else failed; a new mu_delegate starts afresh.
    const task = out?.task as { stale?: unknown; state?: unknown } | undefined;
    if (typeof task?.stale === "string")
      throw new SpawnFail(
        `the attempt of ${ws}/${call.task} is stale: its agent was ${task.stale}; the replacement was left alone. This call cannot run again; issue a new ${DELEGATE_TOOL} call`,
        task.state === "unknown" ? "unknown" : "refused",
      );
    const spawned = (out?.agent as { name?: unknown } | undefined)?.name;
    // No multiplexer, nothing spawned: start() runs it as a child pi instead.
    // Only this error: any other failure is not a licence to start it twice.
    if (typeof spawned !== "string" && out?.error === "NoMultiplexerError")
      throw new SpawnFail("no multiplexer", "nomux");
    // No agent in the reply: the spawn itself failed, nothing is up.
    if (typeof spawned !== "string" && signal?.aborted)
      throw new SpawnFail("cancelled while it spawned; the spawn rolled back", "aborted");
    if (typeof spawned !== "string") {
      const msg = failure("mu agent spawn", r).message;
      // A refusal that fails the same on every reissue is final, not 'reissue'.
      if (out?.error === "WorktreeVcsRequiredError")
        throw new SpawnFail(`${msg}. Pass cwd: <a git repo>`, "refused");
      // The call's one attempt (--attempt <its task>) was delivered and its agent is gone: every
      // reissue would hit the same receipt. Final: the call ends; a new mu_delegate starts afresh.
      if (out?.error === "SpawnAttemptEndedError")
        throw new SpawnFail(
          `${msg}. This call cannot run again (its attempt ended); issue a new ${DELEGATE_TOOL} call`,
          "refused",
        );
      throw new SpawnFail(msg, out?.error === "UsageError" ? "refused" : "unsent");
    }
    const name = spawned;
    // The agent record's SQL keys: `id` is the registry incarnation.
    const row = out?.agent as { pane_id?: unknown; id?: unknown; cwd?: unknown } | undefined;
    const identity: DelegateIdentity | undefined =
      typeof row?.pane_id === "string" && Number.isSafeInteger(row.id)
        ? { paneId: row.pane_id, incarnation: row.id as number }
        : undefined;
    if (signal?.aborted) {
      // The user cancelled while the pane came up: take it down again.
      await closeDelegate(name, identity, ws);
      throw new SpawnFail("cancelled while it spawned", "aborted");
    }
    // A fresh spawn reports its control socket; a replay answers from the
    // journal and carries none (the send below is the proof).
    if (out?.ctl !== undefined && out.ctl !== "ok") {
      throw new SpawnFail(
        `${ws}/${name} spawned but its control socket is ${String(out.ctl)}, so its answer cannot come back. Pane kept; close it with: mu agent close ${name} -w ${ws}`,
        "kept",
      );
    }
    const sent = out?.send as
      | { ok?: unknown; error?: unknown; runs?: unknown; message?: unknown; sessionFile?: unknown }
      | undefined;
    if (sent?.ok !== true && sent?.error === "AgentSendIndeterminateError") {
      // The prompt may already be running: keep the pane, never auto-retry.
      const reason = typeof sent.message === "string" ? sent.message : "no reply";
      throw new SpawnFail(
        `mu agent send to ${ws}/${name}: delivery unknown (${reason}). Pane kept; do NOT resend blindly. Check with: mu agent read ${name} --text -n 20 -w ${ws} (or attach), then close it with: mu agent close ${name} -w ${ws}`,
        "unknown",
      );
    }
    if (sent?.ok !== true) {
      // Nothing reached it: the pane is just an idle pi. Take it down.
      const c = await closeDelegate(name, identity, ws);
      const pane = c.closed
        ? "Pane closed."
        : `Pane kept (${c.why}); close it with: mu agent close ${name} -w ${ws}`;
      const reason = typeof sent?.message === "string" ? sent.message : why(r);
      throw new SpawnFail(
        `mu agent send to ${ws}/${name} failed (exit ${r.code}): ${reason}. ${pane}`,
        "unsent",
      );
    }
    const attach: unknown = out?.attach;
    // The worktree is the agent's cwd (`agents.cwd`).
    const wsPath =
      req.workspace === true || req.mule !== undefined
        ? (row as { cwd?: unknown } | undefined)?.cwd
        : undefined;
    return {
      name,
      // A pi just spawned has settled no run, so 0 is exact when an older
      // extension's reply carries no runs.
      runs: typeof sent.runs === "number" ? sent.runs : 0,
      ...(identity ? { identity } : {}),
      ...(typeof attach === "string" ? { attach } : {}),
      ...(typeof wsPath === "string" ? { workspace: wsPath } : {}),
      ...(typeof sent.sessionFile === "string" ? { sessionFile: sent.sessionFile } : {}),
    };
  }

  /** Check `record` names a real task, before anything spawns. */
  async function resolveRecord(raw: unknown): Promise<RecordTarget | undefined> {
    if (raw === undefined) return undefined;
    const r = raw as { task?: unknown; workstream?: unknown } | null;
    const task = typeof r?.task === "string" ? r.task : "";
    if (task.trim() === "") throw new Error("mu_delegate: record.task must name a task");
    // The one validator (never trims): an empty, blank or padded scope is an
    // error here, as it is at the CLI, never another valid workstream.
    const scope = (value: string, what: string): string => {
      const problem = workstreamNameProblem(value, what);
      if (problem !== undefined) throw new Error(`mu_delegate: ${problem} Nothing spawned.`);
      return value;
    };
    const rawWs = r?.workstream;
    const ws =
      rawWs === undefined || rawWs === null
        ? ""
        : scope(typeof rawWs === "string" ? rawWs : String(rawWs), "record.workstream");
    const slash = task.indexOf("/");
    if (slash >= 0) {
      const refProblem = qualifiedRefProblem(task);
      if (refProblem !== undefined) throw new Error(`mu_delegate: ${refProblem} Nothing spawned.`);
      const prefix = task.slice(0, slash);
      if (ws && ws !== prefix) {
        throw new Error(
          `mu_delegate: record.task ${task} conflicts with record.workstream ${ws}. Nothing spawned.`,
        );
      }
    }
    if (task !== task.trim()) {
      throw new Error(
        `mu_delegate: record.task ${JSON.stringify(task)} has surrounding whitespace. Nothing spawned.`,
      );
    }
    // Scope is explicit: <ws>/<task> or record.workstream. mu has no ambient
    // default, so refuse here, before anything spawns, rather than let `task
    // show` guess or fail after the fact.
    if (!ws && slash < 0) {
      throw new Error(
        `mu_delegate: record.task ${task} needs a workstream: pass record.task as <workstream>/${task}, or set record.workstream. Nothing spawned.`,
      );
    }
    const shown = await mu(["task", "show", task, ...(ws ? ["-w", ws] : []), "--json"]);
    const out = json(shown);
    // `show` names the task by `id` (its local_id) and its workstream by `workstream`.
    const t = out?.task as { id?: unknown; workstream?: unknown } | undefined;
    if (shown.code !== 0 || typeof t?.id !== "string" || typeof t.workstream !== "string") {
      throw new Error(
        `mu_delegate: record task ${ws ? `${ws}/` : ""}${task} not found (exit ${shown.code}): ${why(shown)}. Nothing spawned.`,
      );
    }
    return { workstream: t.workstream, task: t.id };
  }

  /** The follow-up's line about where the answer is durable (a failed record only). */
  const recordedLine = (call: CallInfo, err: string): string =>
    `Recording failed: ${err}. The call ${call.callId} is still open; its answer is in this message. Record it yourself.`;

  /**
   * Record one finished wait, then let the settle show it. The result is made
   * durable FIRST: the verdict on the judged task, then the delegate's report
   * and close, in one op group (`mu delegates finish`). A run with no final
   * answer records what the follow-up used to say (outcome, error, what to do,
   * session, partial text, pane tail). Only a `done` call may then lose its
   * pane. A record that failed leaves nothing for a wait to find: that answer
   * alone is sent whole, as a follow-up.
   */
  async function deliver(
    call: CallInfo,
    name: string,
    wait: MuResult,
    keep: boolean,
    extras: MessageExtras,
    identity?: DelegateIdentity,
  ) {
    const ws = call.workstream;
    const agent = (json(wait)?.agents as WaitAgent[] | undefined)?.[0];
    const outcome = agent?.outcome;
    const tail =
      outcome === "done" || outcome === "timeout" || outcome === "pending" || outcome === "error"
        ? undefined
        : (await mu(["agent", "read", name, "--text", "-n", "50", "-w", ws])).stdout;
    const sessionFile = agent?.sessionFile ?? extras.sessionFile;
    const x: MessageExtras = {
      ...extras,
      workstream: ws,
      ...(sessionFile ? { sessionFile } : {}),
      ...(tail ? { tail } : {}),
    };
    // A blocked run is mid-flight: no partial text, which could read as its answer.
    const partial =
      outcome !== "done" && outcome !== "blocked" && sessionFile
        ? lastAssistantTextIn(sessionFile)
        : undefined;
    // What a gap records: its own wording (the pane is kept for every outcome but
    // empty, and the pane line is the only difference), plus what it wrote so far.
    const kept: PaneFate = {
      closed: false,
      why: outcome === "blocked" ? "waiting on a dialog" : "kept as evidence",
    };
    const gap = () =>
      [
        delegateMessage(
          name,
          agent,
          outcome === "empty" ? ({ closed: !keep } as PaneFate) : kept,
          x,
        ),
        partial ? `Partial answer so far:\n${partial}` : undefined,
      ]
        .filter((v) => v !== undefined)
        .join("\n\n");
    let fin: FinishResult | undefined;
    let finErr = "unknown error";
    try {
      fin = await calls.finish(call.callId, {
        outcome: outcome ?? "no result",
        text: outcome === "done" ? (agent?.lastText ?? "") : gap(),
        ...(extras.elapsedMs !== undefined ? { elapsedMs: extras.elapsedMs } : {}),
        author: name,
      });
    } catch (e) {
      finErr = errText(e);
    }
    const finishedAt = Date.now(); // durable by now: a wait started later can consume it
    // Close only after a clean finish that is on record: a died or timed-out
    // pane, or one whose record failed, is evidence.
    let pane: PaneFate = { closed: false, why: "keep: true" };
    if (outcome === "blocked") pane = kept;
    else if (outcome !== "done" && outcome !== "empty") pane = kept;
    else if (fin === undefined || (fin.state !== "done" && outcome === "done"))
      pane = { closed: false, why: "its result is not recorded" };
    else if (!keep) pane = await closeDelegate(name, identity, ws);
    const t3Result =
      outcome === "done"
        ? agent?.lastText?.trim() || fin?.verdict || undefined
        : partial?.trim() || agent?.lastError || fin?.error || outcome || "failed";
    reportT3(call, name, mapDelegateOutcomeToT3State(outcome), {
      ...(sessionFile ? { sessionFile } : {}),
      ...(t3Result ? { result: t3Result } : {}),
      terminal: true,
    });
    if (fin === undefined) {
      // Nothing durable for the settle to show: the whole answer, once, here.
      await send(
        {
          customType: DELEGATE_MESSAGE_TYPE,
          content: `${delegateMessage(name, agent, pane, x)}\n\n${recordedLine(call, finErr)}`,
          display: true,
          details: { name, workstream: ws, call_id: call.callId, outcome: outcome ?? null },
        },
        { deliverAs: "followUp", triggerTurn: true },
        "unrecorded",
      );
      return;
    }
    if (settledAlready(call.callId, finishedAt)) return; // a settle consumed it during the close
    owed.set(call.callId, {
      callId: call.callId,
      name,
      workstream: ws,
      task: call.task,
      // A failed record says so (the answer is kept as the report): record it yourself.
      outcome:
        fin.state === "failed" && fin.error
          ? `${outcome ?? "no result"}, NOT recorded: ${fin.error}`
          : (outcome ?? "no result"),
      ...(fin.verdict ? { verdict: fin.verdict } : {}),
      ...(call.record && fin.recorded
        ? { record: `${call.record.workstream}/${call.record.task}` }
        : {}),
      ...(pane.closed ? {} : { kept: pane.why }),
      at: finishedAt,
    });
    reportPending();
    wakeIfIdle();
  }

  /**
   * Watch one running pane delegate (`mu agent wait` past `runs`) and deliver
   * its answer when its run settles. Used by a fresh start and by a reloaded
   * runtime re-adopting a call the previous runtime was watching.
   */
  async function watch(
    call: CallInfo,
    name: string,
    runs: number,
    o: {
      keep: boolean;
      timeoutS: number;
      queuedAs?: string;
      attach?: string;
      workspace?: string;
      sessionFile?: string;
      identity?: DelegateIdentity;
      /** Epoch ms the delegate started running (default now). A re-adopted call
       *  passes its durable start, so `timeoutS` stays one deadline across reloads. */
      startedAt?: number;
      /** Runs once the call is in `inflight`, before its wait starts. */
      tracked?: () => Promise<void>;
    },
  ): Promise<Inflight> {
    const ws = call.workstream;
    const key = inflightKey(ws, name);
    const entry: Inflight = {
      abort: new AbortController(),
      call,
      cancelling: false,
      ...(o.sessionFile ? { sessionFile: o.sessionFile } : {}),
      ...(o.identity ? { identity: o.identity } : {}),
    };
    inflight.set(key, entry);
    reportT3(call, name, "running", { ...(o.sessionFile ? { sessionFile: o.sessionFile } : {}) });
    // The slot is released only now that the call is counted in `inflight`.
    if (o.tracked === undefined) reportPending();
    await o.tracked?.();
    // The send's `runs` is pi's count before this prompt: waiting past it
    // catches the run even if it settled before this wait started.
    const started = o.startedAt ?? Date.now();
    // What is left of the deadline; at least 1 s, so a run that settled while no
    // runtime watched (`--after-runs` still counts it) is recorded, not timed out.
    const left = Math.max(1, Math.ceil(o.timeoutS - (Date.now() - started) / 1000));
    const waiting = mu(
      [
        "agent",
        "wait",
        name,
        "-w",
        ws,
        "--json",
        "--timeout",
        String(left),
        "--after-runs",
        String(runs),
      ],
      entry.abort.signal,
    );
    const settle = async (r: MuResult) => {
      trace("settle", { call: call.callId, name, code: r.code });
      recording.add(call.callId);
      forget(key);
      try {
        await deliver(
          call,
          name,
          r,
          o.keep,
          {
            timeoutS: o.timeoutS,
            elapsedMs: Date.now() - started,
            ...(o.queuedAs ? { queuedAs: o.queuedAs } : {}),
            ...(o.attach ? { attach: o.attach } : {}),
            ...(o.workspace ? { workspace: o.workspace } : {}),
            ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
          },
          entry.identity,
        );
      } catch (e) {
        reportT3(call, name, "failed", {
          ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
          result: errText(e),
          terminal: true,
        });
        // A throw here would be an unhandled rejection and a lost answer.
        const content = `Delegate ${ws}/${name} settled, but delivering its answer failed: ${e instanceof Error ? e.message : String(e)}. Read it with: mu agent read ${name} --text -n 50 -w ${ws}`;
        await Promise.resolve(
          send(
            {
              customType: DELEGATE_MESSAGE_TYPE,
              content,
              display: true,
              details: { name, workstream: ws, outcome: null, closed: false },
            },
            { deliverAs: "followUp", triggerTurn: true },
            "deliver-failed",
          ),
        ).catch(() => {});
      } finally {
        recording.delete(call.callId);
        reportPending();
      }
    };
    void waiting.then(async (r) => {
      if (inflight.get(key) !== entry) return; // cancelled or shut down
      if (entry.cancelling) entry.parked = () => settle(r);
      else await settle(r);
    });
    return entry;
  }

  /** Spawn, send, and watch one registered call. The caller holds one
   *  `starting` slot and has already moved the call to `starting`; the slot
   *  is released once the delegate is in `inflight` (or on failure). A
   *  failure is made durable here: nothing sent leaves the call refused
   *  (reissuable), a pane that may be running fails it with the pane kept.
   *  Returns the tool result. */
  async function start(
    call: CallInfo,
    signal: AbortSignal | undefined,
    ctx: DelegateCtx | undefined,
    queuedAs?: string,
  ): Promise<ToolResult> {
    let slotHeld = true;
    const freeSlot = () => {
      if (slotHeld) {
        starting--;
        reportPending();
      }
      slotHeld = false;
    };
    reportPending(); // the count moves at once, before the pane exists
    const ws = call.workstream;
    const req = call.request;
    try {
      const keep = req.keep === true;
      const timeoutS = req.timeoutS ?? DELEGATE_TIMEOUT_S;
      // Without --cwd the pane inherits the mux session's start dir (wherever
      // the FIRST scratch spawn ran), and a missing dir silently becomes
      // $HOME: pin it to the caller's and check it exists.
      const ended = () => new SpawnFail(`mu_delegate: ${SESSION_ENDED}`, "unsent");
      let spawned: Awaited<ReturnType<typeof spawn>>;
      // Every refusal from here on goes through settleFailedStart: the call is
      // already `starting`, and a throw past it would strand it there.
      try {
        let cwd: string | undefined;
        if (req.workspace !== true && req.mule === undefined) {
          cwd = req.cwd ? req.cwd : (ctx?.cwd ?? process.cwd());
          if (!isDir(cwd))
            throw new SpawnFail(`mu_delegate: cwd ${cwd} is not a directory`, "unsent");
        }
        // Shut down before the spawn (a queued call drained while shutdown ran): no pane.
        if (closed) throw ended();
        spawned = await spawn(call, req.text, cwd, signal);
      } catch (e) {
        // No mux: run it as a child process, unless shutdown ran during the probe or mule was requested.
        if (e instanceof SpawnFail && e.kind === "nomux" && !closed && req.mule === undefined) {
          freeSlot(); // startProcess counts it in inflight at once
          return startProcess(call);
        }
        const fail =
          e instanceof SpawnFail
            ? e.kind === "nomux"
              ? req.mule !== undefined
                ? new SpawnFail(
                    `mu_delegate: mule (${req.mule}) requires a multiplexer (tmux or Rex)`,
                    "refused",
                  )
                : ended()
              : e
            : new SpawnFail(errText(e), "unsent");
        await settleFailedStart(call, fail);
        throw new Error(
          fail.kind === "unsent"
            ? `${fail.message}. The call is durable and refused: reissue it with ${DELEGATE_REISSUE_TOOL} { call_id: "${call.callId}" } (task ${ws}/${call.task}).`
            : `${fail.message}. Recorded on ${ws}/${call.task} as failed.`,
        );
      }
      const { name, runs, attach, workspace, sessionFile, identity } = spawned;
      if (closed) {
        // Shut down during the spawn: nothing will watch this pane. Close it, end the call.
        const c = await closeDelegate(name, identity, ws);
        await calls
          .finish(call.callId, {
            outcome: "cancelled",
            text: `Its session ended while it spawned.${c.closed ? "" : ` Pane ${ws}/${name} kept: ${c.why}`}`,
            author: call.caller,
          })
          .catch((e: unknown) =>
            trace("finish.closed.failed", { call: call.callId, error: errText(e) }),
          );
        throw new Error(`mu_delegate: its session ended while ${ws}/${name} spawned`);
      }
      await watch(call, name, runs, {
        keep,
        timeoutS,
        ...(queuedAs ? { queuedAs } : {}),
        ...(attach ? { attach } : {}),
        ...(workspace ? { workspace } : {}),
        ...(sessionFile ? { sessionFile } : {}),
        ...(identity ? { identity } : {}),
        tracked: async () => {
          freeSlot(); // now counted in inflight
          reportPending();
          await calls
            .mark(call.callId, "running", { agent: name, ...(identity ? { identity } : {}) })
            .catch((e) => {
              trace("mark.running.failed", { call: call.callId, error: errText(e) });
            });
        },
      });
      const lines = [
        `Delegated to ${ws}/${name} (task ${ws}/${call.task}, call ${call.callId}). Its answer arrives with your next settle (and stays on the task: mu task notes ${call.task} -w ${ws}); carry on, or end your turn if your next step needs it. Do not poll.`,
        workspace ? `Workspace: ${workspace}` : undefined,
        attach ? `Attach: ${attach}` : undefined,
        `Cancel: ${DELEGATE_CANCEL_TOOL} { name: "${name}" }`,
      ].filter((x) => x !== undefined);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          name,
          workstream: ws,
          task: `${ws}/${call.task}`,
          state: "running",
          call_id: call.callId,
          attach: attach ?? null,
          workspace: workspace ?? null,
          keep,
        },
      };
    } finally {
      // A start that threw frees its slot here, and a call queued while it
      // was starting must take that slot: drain whether queued or direct.
      freeSlot();
      drain();
    }
  }

  /**
   * No multiplexer: run the call as a child `pi --mode rpc` through
   * `mu delegates run <call-id>`, which sends once, waits, finishes the call
   * durably (verdict, report, close) and stops the child before it prints its
   * one result. The delegate is named by its task; there is no pane to attach
   * or close, and `keep` needs a pane (the run would hold its child forever),
   * so it is dropped here. A refused run (nothing sent) stays reissuable.
   */
  /** A run that exited without finishing its call (killed before its own
   *  signal handler, or a crash) must not leave it starting: finish it. A
   *  finished call ignores this, so the normal path writes nothing. */
  const finishOrphan = (call: CallInfo, outcome: string, text: string) =>
    calls.finish(call.callId, { outcome, text, author: call.caller }).catch((e: unknown) => {
      trace("finishOrphan.failed", { call: call.callId, error: errText(e) });
      return undefined;
    });

  function startProcess(call: CallInfo): ToolResult {
    const ws = call.workstream;
    const name = call.task;
    const key = inflightKey(ws, name);
    const entry: Inflight = { abort: new AbortController(), call, cancelling: false };
    inflight.set(key, entry);
    reportT3(call, name, "running");
    reportPending();
    const settle = async (r: MuResult) => {
      const o = (json(r) ?? {}) as ProcessRun;
      forget(key);
      if (o.outcome === undefined || o.state === "refused") {
        const text = processFailedText(call, o, why(r), r.code, DELEGATE_REISSUE_TOOL);
        reportT3(call, name, "failed", {
          ...(o.sessionFile ? { sessionFile: o.sessionFile } : {}),
          result: text,
          terminal: true,
        });
        if (o.state !== "refused") await finishOrphan(call, "error", text);
        startFailed(name, new Error(text), "Delegate");
        return;
      }
      // The run finished the call durably (verdict, report, close): owed to the settle.
      const finishedAt = Date.now();
      recording.add(call.callId);
      const verdict = await calls
        .show(call.callId)
        .then((x) => x.verdict ?? undefined)
        .catch(() => undefined)
        .finally(() => recording.delete(call.callId));
      const procResult = o.answer?.trim() || verdict || undefined;
      reportT3(call, name, mapDelegateOutcomeToT3State(o.outcome), {
        ...(o.sessionFile ? { sessionFile: o.sessionFile } : {}),
        ...(procResult ? { result: procResult } : {}),
        terminal: true,
      });
      if (settledAlready(call.callId, finishedAt)) {
        reportPending();
        return;
      }
      owed.set(call.callId, {
        callId: call.callId,
        name,
        workstream: ws,
        task: call.task,
        outcome: o.outcome,
        ...(verdict ? { verdict } : {}),
        ...(call.record && o.state === "done"
          ? { record: `${call.record.workstream}/${call.record.task}` }
          : {}),
        at: finishedAt,
      });
      reportPending();
      wakeIfIdle();
    };
    // A cancel's SIGTERM aborts the turn, finishes the call, then stops the
    // child (up to ~11 s); SIGKILL before that would orphan the child pi.
    const running = mu(
      ["delegates", "run", call.callId, "--no-keep", "--json"],
      entry.abort.signal,
      undefined,
      { drainMs: 20_000 },
    );
    entry.process = running;
    void running.then(async (r) => {
      if (inflight.get(key) !== entry) return; // cancelled or shut down
      await settle(r);
    });
    return processStarted(call, DELEGATE_CANCEL_TOOL);
  }

  /** Make a failed start durable: unsent -> refused (reissuable, brief kept);
   *  a possibly-running pane -> finished as failed; a cancel -> cancelled. */
  async function settleFailedStart(call: CallInfo, fail: SpawnFail): Promise<void> {
    try {
      if (fail.kind === "unsent") await calls.mark(call.callId, "refused", { error: fail.message });
      else
        await calls.finish(call.callId, {
          outcome:
            fail.kind === "aborted" ? "cancelled" : fail.kind === "unknown" ? "unknown" : "error",
          text: fail.message,
          author: call.caller,
        });
    } catch (e) {
      trace("settleFailedStart.failed", { call: call.callId, error: errText(e) });
    }
  }

  /** The delegate's own pi session file, for a never-started or cancelled call: none. */
  const callIdIn = (name: string) => name.startsWith("pi:");

  /** Admit a registered call: a free slot starts it now, else the queue holds
   *  it. (Refusal past the queue is decided by the caller, before it registers.) */
  const admission = (): "starting" | "queued" | "refused" => {
    const max = delegateMax();
    if (inflight.size + starting < max) return "starting";
    return queue.length < DELEGATE_QUEUE_FACTOR * max ? "queued" : "refused";
  };

  /** The text and details of a call that was queued or refused. */
  const queuedResult = (
    call: CallInfo,
    state: "queued" | "refused",
    handle: string,
    position: number,
  ): ToolResult => {
    const max = delegateMax();
    const taskRef = `${call.workstream}/${call.task}`;
    const text =
      state === "refused"
        ? `REFUSED, not started: ${inflight.size + starting} running and ${queue.length} queued (MU_DELEGATE_MAX=${max}). The call is durable (task ${taskRef}, call ${call.callId}) and will NOT start on its own. Reissue it once slots free, as answers arrive: ${DELEGATE_REISSUE_TOOL} { call_id: "${call.callId}" }. List: mu delegates.`
        : `Queued as ${handle} (#${position}; ${inflight.size + starting} running, MU_DELEGATE_MAX=${max}; task ${taskRef}, call ${call.callId}). It starts when a slot frees, and its answer arrives with a settle like any delegate's; do not poll. Cancel: ${DELEGATE_CANCEL_TOOL} { name: "${handle}" }`;
    return {
      content: [{ type: "text", text }],
      details: {
        name: handle,
        workstream: call.workstream,
        task: taskRef,
        state,
        call_id: call.callId,
        ...(state === "queued" ? { queued: true, position } : { refused: true }),
      },
    };
  };

  pi.registerTool({
    name: DELEGATE_TOOL,
    label: "mu delegate",
    description: `Subagent: run one self-contained task in a fresh pi agent (its own mux pane in mu's ${W} workstream; with no tmux or Rex, a child pi process with no pane) while you keep working. Use it whenever you would reach for a subagent: research, a review, a draft, an investigation, or a refuter of a claim, plan or fix before you act on it; call it several times to fan out in parallel (at most ${delegateMax()} run at once; up to ${DELEGATE_QUEUE_FACTOR * delegateMax()} more are queued and start as slots free; past that a call is refused: durable, reissue it with ${DELEGATE_REISSUE_TOOL}). Every call is a mu task (kind delegate): the result names it, and the full answer stays on it. The subagent starts with no context, in your working directory: put everything it needs in task. The call returns at once and the answer arrives later, with a settle (a wave's as ONE summary): carry on with other work, or end your turn if your next step needs the answer (it resumes you). The pane closes after a clean finish; keep: true leaves it open (needs a mux). When the check judges a mu task, set record so its verdict lands on that task; leave it out when there is no task. Set wave to group a fan-out (mu delegates tally).`,
    promptSnippet:
      "Subagent: delegate a self-contained task to a background pi agent; its answer arrives later, with a settle",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "The complete task, with all context it needs" },
        label: {
          type: "string",
          description:
            "Short label naming the delegate, e.g. 'review' → delegate-review. Use one per subtask when fanning out.",
        },
        brief: {
          type: "string",
          description:
            "Optional standing role or rules, sent before the task, e.g. 'You are a reviewer; read only.' The rules are instructions, not enforced. The job itself goes in task.",
        },
        cwd: {
          type: "string",
          description:
            "Working directory for the delegate (default: yours); with workspace, the git repo the worktree is made from",
        },
        timeout: {
          type: "number",
          exclusiveMinimum: 0,
          description: `Seconds to wait for the answer (default ${DELEGATE_TIMEOUT_S}). On timeout you get a "still running" answer instead, and the real answer will not arrive later; the subagent keeps running in its pane.`,
        },
        workspace: {
          type: "boolean",
          description:
            "For tasks that edit files: its own git worktree branched from the current commit of the repo at cwd (default: yours). The result names the path; changes stay there until you merge them. This isolates repository edits only: the subagent runs as you, with your files, environment and network.",
        },
        mule: {
          type: "string",
          description:
            "Run local pi with a remote worktree on this static mule host profile (requires a multiplexer; implies a remote worktree). Use cwd to name a remote repo root instead of the profile's default. Lets review or verification delegates run builds and tests on the remote host.",
        },
        cli: {
          type: "string",
          description:
            "Agent CLI key (default pi). Only keys with $MU_<KEY>_COMMAND set in pi's environment exist; to pick a model, use model instead.",
        },
        model: {
          type: "string",
          description:
            "Model for the subagent, passed to pi as --model and appended to the cli's command: '<provider>/<model>' from a `pi --list-models` row, optionally ':<effort>' (off|minimal|low|medium|high|xhigh|max). Pick tier and effort per role (the mu skill's models recipe): medium unless the work needs more, since high and above can multiply run time; a check or review takes the author's tier or higher, another family, high effort. Default: the cli's own model. Use it to vary models across a review panel.",
        },
        keep: {
          type: "boolean",
          description:
            "Keep the pane after it finishes, to talk to it again (needs a mux; ignored without one)",
        },
        record: {
          type: "object",
          description:
            "When the answer arrives, write its VERDICT/EVIDENCE onto this task as a note (for a check that judges a mu task; omit with no task); name the workstream: task as <ws>/<task>, or set workstream.",
          properties: {
            task: { type: "string" },
            workstream: { type: "string" },
          },
          required: ["task"],
          additionalProperties: false,
        },
        wave: {
          type: "string",
          description:
            "Label grouping the calls of one fan-out; `mu delegates tally -w <workstream> --wave <label>` counts their verdicts per judged task.",
        },
        workstream: {
          type: "string",
          description: `Workstream that holds the delegate task and runs the delegate (default: ${W}).`,
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      bindStatus(ctx);
      const task = typeof params.task === "string" ? params.task.trim() : "";
      if (!task) throw new Error("mu_delegate needs a non-empty task");
      const t = params.timeout;
      if (t !== undefined && !(typeof t === "number" && Number.isFinite(t) && t > 0))
        throw new Error(
          `mu_delegate: timeout must be a positive number of seconds (got ${JSON.stringify(t)})`,
        );
      let mule: string | undefined;
      if (params.mule !== undefined) {
        mule = typeof params.mule === "string" ? params.mule.trim() : "";
        if (!mule)
          throw new Error(
            `mu_delegate: mule must be a non-empty host profile name (got ${JSON.stringify(params.mule)})`,
          );
      }
      // With workspace or mule, cwd is only what the caller named (the repo to branch; remote with mule).
      const callCwd =
        typeof params.cwd === "string" && params.cwd
          ? params.cwd
          : params.workspace !== true && mule === undefined
            ? (ctx?.cwd ?? process.cwd())
            : undefined;
      if (callCwd !== undefined && mule === undefined && !isDir(callCwd))
        throw new Error(`mu_delegate: cwd ${callCwd} is not a directory`);
      let model: string | undefined;
      if (params.model !== undefined && params.model !== "") {
        model = normalizeModel(params.model);
        if (!model)
          throw new Error(
            `mu_delegate: model must be one pi model id like 'provider/id:thinking', as listed by \`pi --list-models\` (got ${JSON.stringify(params.model)}); omit it for the cli's default`,
          );
      }
      let workstream = W;
      if (params.workstream !== undefined) {
        const problem = workstreamNameProblem(
          typeof params.workstream === "string" ? params.workstream : String(params.workstream),
          "workstream",
        );
        if (problem !== undefined) throw new Error(`mu_delegate: ${problem} Nothing spawned.`);
        workstream = params.workstream as string;
      }
      if (
        params.wave !== undefined &&
        (typeof params.wave !== "string" || params.wave.trim() === "")
      )
        throw new Error(
          `mu_delegate: wave must be a non-empty label (got ${JSON.stringify(params.wave)})`,
        );
      const record = await resolveRecord(params.record);
      const brief = typeof params.brief === "string" ? params.brief.trim() : "";
      const label =
        typeof params.label === "string" && params.label.trim() ? params.label.trim() : undefined;
      // Count slots synchronously, before any await: parallel calls in one
      // turn all run this line before the first register returns.
      const decision = admission();
      const handle = decision === "starting" ? "" : `queued-${++queueSeq}`;
      if (decision === "starting") starting++;
      // Never the inherited PI_SESSION_ID: a nested pi would register under its parent's session.
      const session = piSessionId(ctx) || `local-${token}`;
      const caller = `pi:${session}`;
      const info: Omit<CallInfo, "task"> = {
        callId: `${caller}:${token}-${++callSeq}`,
        caller,
        workstream,
        ...(typeof params.wave === "string" ? { wave: params.wave.trim() } : {}),
        ...(record ? { record } : {}),
        request: {
          text: brief ? `${brief}\n\n${task}` : task,
          ...(label ? { label } : {}),
          ...(typeof params.cli === "string" && params.cli ? { cli: params.cli } : {}),
          ...(model ? { model } : {}),
          ...(callCwd !== undefined ? { cwd: callCwd } : {}),
          ...(params.workspace === true ? { workspace: true } : {}),
          ...(mule ? { mule } : {}),
          ...(typeof t === "number" ? { timeoutS: Math.ceil(t) } : {}),
          ...(params.keep === true ? { keep: true } : {}),
        },
      };
      if (decision === "starting") {
        // Durable before it spawns: a start that fails here frees its slot.
        let reg: Awaited<ReturnType<typeof calls.register>>;
        try {
          reg = await calls.register(info, "starting");
        } catch (e) {
          starting--;
          reportPending();
          drain();
          throw new Error(
            `mu_delegate: could not register the call: ${errText(e)}. Nothing spawned.`,
          );
        }
        return start(reg.call, signal, ctx);
      }
      if (decision === "refused") {
        let reg: Awaited<ReturnType<typeof calls.register>>;
        try {
          reg = await calls.register(info, "refused");
        } catch (e) {
          throw new Error(
            `mu_delegate: could not register the call: ${errText(e)}. Nothing spawned.`,
          );
        }
        return queuedResult(reg.call, "refused", handle, 0);
      }
      // Full: wait in the queue (FIFO, up to DELEGATE_QUEUE_FACTOR caps' worth).
      const entry: Queued = {
        handle,
        call: { ...info, task: "" },
        ctx,
        registered: Promise.resolve(),
      };
      entry.registered = calls.register(info, "queued").then((reg) => {
        entry.call = reg.call;
      });
      queue.push(entry);
      reportT3(entry.call, entry.call.request.label || handle, "queued");
      reportPending();
      try {
        await entry.registered;
      } catch (e) {
        const at = queue.indexOf(entry);
        if (at >= 0) queue.splice(at, 1);
        removeT3Child(entry.call.callId);
        reportPending();
        throw new Error(`mu_delegate: could not register the call: ${errText(e)}. Nothing queued.`);
      }
      return queuedResult(entry.call, "queued", handle, queue.indexOf(entry) + 1 || queue.length);
    },
  });

  pi.registerTool({
    name: DELEGATE_REISSUE_TOOL,
    label: "mu delegate reissue",
    description: `Run a call ${DELEGATE_TOOL} refused (the queue was full): same call, same task, never a second verdict. Takes the call_id from the refusal; starts now if a slot is free, else queues.`,
    parameters: {
      type: "object",
      properties: { call_id: { type: "string", description: "The refused call's id" } },
      required: ["call_id"],
      additionalProperties: false,
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      bindStatus(ctx);
      const callId = typeof params.call_id === "string" ? params.call_id : "";
      if (!callId) throw new Error(`${DELEGATE_REISSUE_TOOL} needs a call_id`);
      const shown = await calls.show(callId).catch((e: unknown) => {
        throw new Error(`${DELEGATE_REISSUE_TOOL}: ${errText(e)}`);
      });
      if (shown.state !== "refused")
        throw new Error(`${DELEGATE_REISSUE_TOOL}: call ${callId} is ${shown.state}, not refused.`);
      // Synchronous from here to the slot count: parallel reissues cannot overfill.
      const decision = admission();
      if (decision === "refused")
        throw new Error(
          `${DELEGATE_REISSUE_TOOL}: still full (${inflight.size + starting} running, ${queue.length} queued). Nothing changed; reissue ${callId} when an answer arrives.`,
        );
      if (decision === "starting") starting++;
      try {
        await calls.mark(callId, decision === "starting" ? "starting" : "queued");
      } catch (e) {
        if (decision === "starting") {
          starting--;
          reportPending();
          drain();
        }
        throw new Error(`${DELEGATE_REISSUE_TOOL}: ${errText(e)}`);
      }
      if (decision === "starting") return start(shown.call, signal, ctx);
      const handle = `queued-${++queueSeq}`;
      queue.push({ handle, call: shown.call, ctx, registered: Promise.resolve() });
      reportT3(shown.call, shown.call.request.label || handle, "queued");
      reportPending();
      return queuedResult(shown.call, "queued", handle, queue.length);
    },
  });

  pi.registerTool({
    name: DELEGATE_CANCEL_TOOL,
    label: "mu delegate cancel",
    description: `Stop a delegate started by ${DELEGATE_TOOL}: abort its turn and close its pane (keep: true leaves the pane open; a mux-free one's child pi is stopped). A queued or refused call is cancelled too (name it by its handle or call_id). The verdict target, if any, gets "no verdict (cancelled)". Its answer is not shown afterwards.`,
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Delegate name (delegate-1), queue handle (queued-2) or call_id",
        },
        keep: { type: "boolean", description: "Leave the pane open after aborting" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      bindStatus(ctx);
      const name = typeof params.name === "string" ? params.name : "";
      if (!name) throw new Error("mu_delegate_cancel needs a name");
      const ownCaller = `pi:${piSessionId(ctx) || `local-${token}`}`;
      const cancelCall = async (
        call: CallInfo,
        author: string,
        text?: string,
        suppressNotify?: boolean,
      ) => {
        try {
          const f = await calls.finish(call.callId, {
            outcome: "cancelled",
            ...(text ? { text } : {}),
            author,
            ...(suppressNotify === true ? { suppressNotify: true } : {}),
          });
          if (f.recorded && call.record)
            return ` Recorded on ${call.record.workstream}/${call.record.task} as a note (no verdict: cancelled).`;
          return f.changed ? ` Task ${call.workstream}/${call.task} closed (cancelled).` : "";
        } catch (e) {
          return ` Recording the cancel failed: ${errText(e)}.`;
        }
      };
      const qi = queue.findIndex((q) => q.handle === name || q.call.callId === name);
      if (qi >= 0) {
        const [q] = queue.splice(qi, 1);
        if (q) {
          reportT3(q.call, q.call.request.label || q.handle, "stopped", {
            result: "Cancelled before starting",
            terminal: true,
          });
        }
        reportPending();
        let recorded = "";
        if (q) {
          await q.registered.catch(() => {});
          recorded = await cancelCall(q.call, q.handle);
        }
        return {
          content: [
            { type: "text", text: `Dropped ${name} from the queue; it never started.${recorded}` },
          ],
          details: { name, workstream: q?.call.workstream ?? W },
        };
      }
      const found = [...inflight].find(
        ([key, e]) =>
          key === name || key === inflightKey(e.call.workstream, name) || e.call.callId === name,
      );
      if (!found && callIdIn(name)) {
        // Not in this runtime (refused, or another session's): cancel the durable call.
        const shown = await calls.show(name).catch((e: unknown) => {
          throw new Error(`mu_delegate_cancel: ${errText(e)}`);
        });
        const suppress = shown.state === "refused" && shown.call.caller === ownCaller;
        const recorded = await cancelCall(shown.call, name, undefined, suppress);
        return {
          content: [{ type: "text", text: `Cancelled ${name} (${shown.state}).${recorded}` }],
          details: { name, workstream: shown.call.workstream },
        };
      }
      const key = found?.[0];
      const entry = found?.[1];
      const ws = entry?.call.workstream ?? W;
      const agentName = key ? key.slice(key.indexOf("/") + 1) : name;
      if (entry?.process && key) {
        // SIGTERM the run: it aborts the child's turn, finishes the call
        // cancelled and stops the child; its log and session file stay.
        entry.abort.abort();
        reportT3(entry.call, agentName, "stopped", { result: "Cancelled", terminal: true });
        forget(key);
        await entry.process;
        await finishOrphan(entry.call, "cancelled", "cancelled");
        const shown = await calls.show(entry.call.callId).catch(() => undefined);
        const where = entry.call.record
          ? ` Recorded on ${entry.call.record.workstream}/${entry.call.record.task} as a note (no verdict: cancelled).`
          : "";
        return {
          content: [
            {
              type: "text",
              text: `Cancelled ${ws}/${agentName} (child pi stopped; call ${shown?.state ?? "cancelling"}).${where}`,
            },
          ],
          details: { name: agentName, workstream: ws },
        };
      }
      if (entry) entry.cancelling = true;
      const ab = await mu(["agent", "abort", agentName, "-w", ws]);
      if (ab.code !== 0) {
        // Not cancelled after all: keep waiting, or deliver what settled meanwhile.
        if (entry) {
          entry.cancelling = false;
          const parked = entry.parked;
          entry.parked = undefined;
          if (parked) void parked();
        }
        throw failure(`mu agent abort ${ws}/${agentName}`, ab);
      }
      if (entry && key) {
        entry.abort.abort();
        reportT3(entry.call, agentName, "stopped", {
          ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
          result: "Aborted",
          terminal: true,
        });
        forget(key);
      }
      let text = `Aborted ${ws}/${agentName}.`;
      // Its transcript; what it wrote before the abort goes into the report.
      const sessionFile = entry?.sessionFile;
      const evidence = evidenceLines({ ...(sessionFile ? { sessionFile } : {}) });
      // The result is durable before the pane goes: the cancel closes the task.
      if (entry)
        text += await cancelCall(
          entry.call,
          agentName,
          sessionFile ? lastAssistantTextIn(sessionFile) : undefined,
        );
      if (params.keep === true) text += " Pane kept.";
      else {
        const c = await closeDelegate(agentName, entry?.identity, ws);
        text += c.closed ? " Pane closed." : ` Pane kept: ${c.why}`;
      }
      if (evidence.length > 0) text += `\n${evidence.join("\n")}`;
      return { content: [{ type: "text", text }], details: { name: agentName, workstream: ws } };
    },
  });

  // A wake enters the conversation at its message_start: at once when pi is
  // idle, or when the running turn drains its follow-ups. Its answers are then
  // in front of the model (as pointers); its turn's settle shows the reports and
  // acks them (`delivered`), so they stay owed (and counted) until then: an
  // interrupt in the wake's own turn still finds them.
  pi.on("message_start", (e) => {
    const m = (e as { message?: { role?: unknown; customType?: unknown; details?: unknown } })
      .message;
    if (m?.role !== "custom" || m.customType !== DELEGATE_MESSAGE_TYPE) return;
    const id = (m.details as { wake?: unknown } | undefined)?.wake;
    if (typeof id !== "number") return;
    for (const c of arriving.get(id)?.calls ?? []) {
      const a = owed.get(c);
      if (!a) continue;
      if (settleAcks()) a.woken = true;
      else owed.delete(c);
    }
    arriving.delete(id);
    reportPending();
  });

  /** Stop waking for these: the reports stay recorded and the next settle's wait
   *  still owes them. One line per answer in the conversation (no turn). `keep`
   *  (an interrupt): the answers stay owed here too, noted once, so a later
   *  settle or wake still delivers them. */
  const dropWakes = (ids: number[], also: string[] = [], keep = false) => {
    const names = new Set(also);
    for (const id of ids) {
      const a = arriving.get(id);
      if (!a) continue;
      arriving.delete(id);
      // pi may still run a send it deferred while settling: no turn.
      for (const o of a.opts ?? []) o.triggerTurn = false;
      for (const c of a.calls) names.add(c);
    }
    const dropped: DroppedWake[] = [];
    for (const c of names) {
      const a = owed.get(c);
      if (!a) continue;
      if (!keep) owed.delete(c);
      else {
        a.woken = false; // its wake's turn was cut short: a later settle wakes for it again
        if (a.noted) continue;
      }
      a.noted = true;
      dropped.push(a);
    }
    reportPending();
    trace("dropped", { calls: dropped.map((d) => d.callId), keep });
    if (dropped.length === 0) return;
    void Promise.resolve(
      send(
        {
          customType: DELEGATE_MESSAGE_TYPE,
          content: droppedNote(dropped),
          display: true,
          details: { dropped: dropped.map((d) => d.callId) },
        },
        { triggerTurn: false },
        "dropped-note",
      ),
    ).catch(() => {});
  };
  /** After a normal settle, with pi idle one tick later (pi runs the sends it
   *  deferred right after this event) and nothing accepted since: a wake pi
   *  accepted that never started was cleared from its queue (the dequeue key, a
   *  failed compaction flush). Resend ONE; lost twice, drop it with a note. With
   *  no wake lost, wake for any answer the settle did not show. */
  const recoverLost = (candidates: number[], ctx: DelegateCtx) => {
    settleCheck = undefined;
    if (closed) return;
    let idle = false;
    try {
      idle = ctx.isIdle?.() ?? true;
    } catch {
      // stale ctx: the next settle looks again
    }
    if (!idle) return;
    // Accepted after the settle began: pi may be about to run it, and its own
    // run settles again.
    if ([...arriving].some(([id, a]) => a.sent && !candidates.includes(id))) return;
    const lost = candidates.filter((id) => arriving.get(id)?.sent);
    dropWakes(lost.filter((id) => arriving.get(id)?.resent));
    const next = lost.find((id) => arriving.has(id));
    const a = next === undefined ? undefined : arriving.get(next);
    if (next === undefined || !a?.message) {
      wake("wake-after-settle");
      return;
    }
    a.resent = true;
    trace("resend", { wake: next, calls: a.calls });
    void Promise.resolve(
      send(a.message, { deliverAs: "followUp", triggerTurn: true }, "resend"),
    ).catch(() => {
      arriving.delete(next);
    });
  };
  pi.on("agent_start", (_e, ctx) => {
    busy = true;
    t3TurnSeq++;
    bindStatus(ctx);
    subagentsHub.flush();
  });
  pi.on("agent_settled", (e, ctx) => {
    busy = false;
    const sent = [...arriving].filter(([, a]) => a.sent).map(([id]) => id);
    // An interrupt (Esc in the pane, a ctl abort, murmur stop) clears pi's queue
    // along with the run: what it held never arrives, and the user stopped. No
    // wake: one note. The answers stay owed: the next settle shows them, and an
    // answer it does not show is woken for after it (recoverLost).
    if ((e as { aborted?: unknown }).aborted === true) {
      clearImmediate(settleCheck);
      dropWakes(sent, [...owed.keys()], true);
      return;
    }
    if (sent.length === 0 && owed.size === 0) return;
    clearImmediate(settleCheck);
    settleCheck = setImmediate(() => recoverLost(sent, ctx));
  });

  // The watchers die with a runtime, but the calls are durable: the next runtime
  // of the same pi session (/reload, resume, `pi -c`) re-adopts this session's
  // `running` pane calls, so no wait owes an answer nobody watches. A call whose
  // agent is gone ends as failed through the same recorder.
  pi.on("session_start", async (_e, ctx) => {
    bindStatus(ctx);
    const session = piSessionId(ctx); // never the inherited parent's PI_SESSION_ID
    if (!session || closed) return;
    const r = await mu(["delegates", "list", "--caller", `pi:${session}`, "--json"]).catch(
      () => undefined,
    );
    const items = (r ? (json(r)?.items as Record<string, unknown>[] | undefined) : undefined) ?? [];
    // Answers recorded that no settle has delivered into this transcript (a reload, a quit
    // before the settle, an interrupt): owed again, counted, and woken for while pi is idle.
    // Without the settle wait (MU_NUDGE=0) the wake itself delivers, so nothing is re-adopted.
    if (settleAcks()) {
      for (const row of items) {
        if (row.settleOwed !== true || typeof row.callId !== "string" || owed.has(row.callId))
          continue;
        const call = callInfoOf(row);
        if (call.caller !== `pi:${session}`) continue;
        owed.set(call.callId, {
          callId: call.callId,
          name: typeof row.agent === "string" ? row.agent : call.task,
          workstream: call.workstream,
          task: call.task,
          outcome: String(row.state),
          ...(typeof row.verdict === "string" ? { verdict: row.verdict } : {}),
          ...(call.record ? { record: `${call.record.workstream}/${call.record.task}` } : {}),
          at: Date.now(),
        });
      }
      reportPending();
      wakeIfIdle();
    }
    for (const row of items) {
      // A mux-free run is its own child (agent = its task) and finishes by itself.
      if (row.state !== "running" || typeof row.agent !== "string" || row.agent === row.task)
        continue;
      const call = callInfoOf(row);
      if (call.caller !== `pi:${session}` || inflight.has(inflightKey(call.workstream, row.agent)))
        continue;
      // One-shot delegates: the first run is the answer, so 0 is the exact baseline.
      // The deadline runs from when it went `running` (the row's last update), not
      // from this reload, so a reload loop never extends it.
      const since = typeof row.updatedAt === "string" ? Date.parse(row.updatedAt) : Number.NaN;
      // What it spawned as, recorded at running: its pane closes as the first runtime's would.
      const identity =
        typeof row.agentPane === "string" && Number.isSafeInteger(row.agentIncarnation)
          ? { paneId: row.agentPane, incarnation: row.agentIncarnation as number }
          : undefined;
      await watch(call, row.agent, 0, {
        keep: call.request.keep === true,
        timeoutS: call.request.timeoutS ?? DELEGATE_TIMEOUT_S,
        ...(Number.isFinite(since) ? { startedAt: since } : {}),
        ...(identity ? { identity } : {}),
      });
    }
  });

  // The watchers die with this runtime (/reload, /new, quit): say which
  // delegates lose their callback, so none is lost silently. The names
  // are also in the tool results, and `mu agent wait` recovers them.
  pi.on("session_shutdown", async (e, ctx) => {
    closed = true;
    // Unset `@mu_pending` (bounded; never rejects) while the rest winds down.
    const unsetPending = clearPendingPaneOption();
    clearImmediate(settleCheck);
    clearImmediate(wakeSoon);
    trace("session_shutdown.state", {
      arriving: [...arriving.values()].map((a) => ({ calls: a.calls, sent: a.sent })),
      owed: [...owed.keys()],
      inflight: [...inflight.keys()],
    });
    // Wakes die with this runtime; the recorded answers stay owed to the next wait.
    arriving.clear();
    owed.clear();
    if (lastStatusText !== undefined) {
      lastStatusText = undefined;
      try {
        uiSetStatus?.(DELEGATE_STATUS_KEY, undefined);
      } catch {
        // best effort on shutdown
      }
    }
    const shutdownReason = (e as { reason?: unknown } | undefined)?.reason;
    const keepT3ForReload =
      shutdownReason === "reload" && [...inflight.values()].some((f) => !f.process);
    if (!keepT3ForReload) {
      t3Children.clear();
      emitT3Subagents();
    }
    if (inflight.size === 0 && queue.length === 0) return unsetPending;
    const shown = (key: string) => (key.startsWith(`${W}/`) ? key.slice(W.length + 1) : key);
    const names = [...inflight].flatMap(([k, e]) => (e.process ? [] : [shown(k)]));
    const procs = [...inflight].flatMap(([k, e]) => (e.process ? [shown(k)] : []));
    const sessions = [...inflight].flatMap(([k, e]) =>
      e.sessionFile ? [`${shown(k)}: ${e.sessionFile}`] : [],
    );
    const dropped = queue.splice(0);
    // A mux-free run is this pi's child: quit cancels it (durably), while a
    // reload or session switch leaves it to finish onto its task.
    const reason = (e as { reason?: unknown } | undefined)?.reason;
    const replacing =
      reason === "reload" || reason === "new" || reason === "resume" || reason === "fork";
    const stopping: Promise<unknown>[] = [];
    for (const f of inflight.values())
      if (!f.process || !replacing) {
        f.abort.abort();
        const call = f.call;
        if (f.process)
          stopping.push(f.process.then(() => finishOrphan(call, "cancelled", "pi quit")));
      }
    inflight.clear();
    reportPending();
    // Quit: each run has cancelled its call and stopped its child before it exits.
    await Promise.all(stopping);
    // A queued call never started and nothing will drain it now: park it as
    // refused (durable, listable, reissuable) instead of leaving it queued forever.
    const refused: string[] = [];
    await Promise.all(
      dropped.map(async (q) => {
        try {
          await q.registered;
          await calls.mark(q.call.callId, "refused", {
            error: SESSION_ENDED,
          });
          refused.push(q.call.callId);
        } catch {
          // best effort: `mu delegates` shows what state it stayed in
        }
      }),
    );
    const parts: string[] = [];
    if (names.length > 0)
      parts.push(
        `${names.length} delegate${names.length === 1 ? "" : "s"} still running: ${names.join(", ")}. ${
          reason === "reload"
            ? "This session's next runtime re-adopts them and delivers their answers."
            : `Their answers will not come back here; use mu agent wait <name> -w ${W} --json.`
        }`,
      );
    if (procs.length > 0)
      parts.push(
        replacing
          ? `${procs.length} mux-free delegate${procs.length === 1 ? "" : "s"} still running: ${procs.join(", ")}. Each finishes onto its task (mu task notes <name> -w ${W}); the answer will not come back here.`
          : `${procs.length} mux-free delegate${procs.length === 1 ? "" : "s"} cancelled: ${procs.join(", ")}.`,
      );
    if (sessions.length > 0) parts.push(`Sessions: ${sessions.join("; ")}.`);
    if (dropped.length > 0)
      parts.push(
        `${dropped.length} queued, never started: ${dropped.map((q) => q.handle).join(", ")}. Re-issue them${refused.length > 0 ? ` (durable and refused: ${DELEGATE_REISSUE_TOOL} in a new pi session; list: mu delegates --all)` : ""}.`,
      );
    const msg = parts.join(" ");
    if (ctx?.hasUI && ctx.ui) ctx.ui.notify(msg, "warning");
    else process.stderr.write(`mu: ${msg}\n`);
    await unsetPending;
  });

  return {
    answerPending: () => arriving.size > 0,
    delivered(shown) {
      if (Array.isArray(shown))
        for (const c of shown) {
          owed.delete(c);
          shownCalls.add(c);
        }
      else {
        const { before } = shown as { before: number };
        drainedBefore = Math.max(drainedBefore, before);
        for (const [c, a] of owed) if (a.at < before) owed.delete(c);
      }
      reportPending();
    },
  };
}
