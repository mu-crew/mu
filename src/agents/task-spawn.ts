// mu — `agent spawn --task`: the task-bound spawn, claim and first prompt as
// ONE journaled attempt (docs/VOCABULARY.md § spawn receipt).
//
// Order of effects, each journaled in `spawn_receipts` BEFORE it happens:
//   reserve (msgId minted, nothing else) -> spawn the pane (the registry id +
//   pane are journaled inside the spawn lock) -> claim the task for THAT id
//   -> `sending` -> write the prompt with the reserved msgId -> sent -> brief.
//
// Failure policy. Everything up to a send that provably never reached pi
// (ctl missing, refused, outdated, busy, a claim that lost its task, a pane
// dead with no write evidence) is UNSENT: the claim is released and the spawn
// rolled back, each only while it is still this attempt's own (identity
// bound; spawn.ts's guards are reused unchanged). From the moment the prompt
// may have been written, anything else is UNKNOWN: pane and claim are KEPT
// (deleteAgent would reopen the task for another dispatch), the receipt says
// `unknown`, and a replay asks the extension ONCE (`status {msgId}`) but
// never resends: an extension keeps only its last 64 ids, so "not found" is
// still UNKNOWN, not unsent.
//
// On `hooks` (spec D17) the worker was launched with no prompt, and the write
// is: wait for its pane's OSC 7501 record (a first-prompt harness has none to
// wait for, and no session id exists before the first Stop), write the brief to
// `.mu/brief-<agent>-<key>.md` in its cwd (with `.mu/.gitignore`), journal
// `sending` with that read as the baseline (session and settled turns, both
// nullable), then paste ONE line pointing at the file, confirmed by the
// record's busy flip or a settled-turn rise. An unconfirmed paste is UNKNOWN; a
// replay reads the pane for a settled turn past the baseline instead of a msgId.
// A remote task spawn that would be on `hooks` (spec D11) is REFUSED before any effect:
// its state read is not built (u6), so its pointer could neither be gated nor confirmed
// (`checkRemoteHooksBrief`). A remote worker on another channel (pi's ctl, Rex's mux, a
// plugin kind's own) writes its brief on the host through the host's exec template (a brief
// over 96 KB is refused before the spawn).
//
// Replay (same task + attempt key). The saved registry id + pane are compared
// with the agent now holding the name; a deleted or replaced one is reported
// `stale`, never swapped for the replacement. A manual DELIVERED attempt whose
// agent is stale has ended: the replay refuses (`SpawnAttemptEndedError`,
// naming the next free key) instead of re-reporting the old delivery. The attempt lock is strict
// (fails closed); the per-session lock stays inside spawnAgent.

import type { ActionContext } from "../action-context.js";
import { withActionContext } from "../action-receipts.js";
import { type AgentRow, getAgentForCleanup, isPendingPaneId } from "../agents.js";
import { getCarrierJobByName } from "../carrier-jobs.js";
import {
  agentChannel,
  awaitHooksSession,
  channelNamed,
  channelTarget,
  deliver,
  type HooksReadiness,
  hooksRunSince,
  isSlashCommand,
  newMsgId,
  parseSessionCommand,
  type SendResult,
  sentRun,
} from "../channels/index.js";
import type { Db } from "../db.js";
import { delegateSessionDir } from "../delegates.js";
import { clearErrorAck } from "../hook-record.js";
import { resolveHost } from "../host-provider.js";
import { LOCAL_LOOP_TRANSPORT, remoteLoopHost } from "../hosts.js";
import { LocalLoopHandbackError } from "../local-loop.js";
import { say } from "../messages.js";
import { activeMux } from "../mux.js";
import { checkDelivery } from "../plugins/channel.js";
import { claimTask, releaseTask, resolveActorIdentity } from "../tasks/claim.js";
import { addNote } from "../tasks/edit.js";
import { TaskAlreadyOwnedError, TaskNotFoundError } from "../tasks/errors.js";
import { getTask, selectTaskNotes, taskIdFor } from "../tasks.js";
import { getWorktreeAt } from "../worktree.js";
import type { TaggedSpawnOutcome } from "./action-spawn.js";
import {
  AgentBusyError,
  AgentCtlUnreachableError,
  AgentEmptySendError,
  AgentExistsError,
  AgentExtensionOutdatedError,
  AgentFreshNeedsCtlError,
  AgentPaneDeadError,
  AgentReplacedError,
  AgentSendGateError,
  AgentSendRefusedError,
  AgentSendUnsupportedError,
  AgentSlashCommandUnsupportedError,
  AgentSteerUnsupportedError,
  SpawnAttemptBusyError,
  SpawnAttemptEndedError,
  SpawnAttemptFailedError,
  SpawnReceiptConflictError,
  SpawnTaskStateError,
  SpawnTrustDialogError,
} from "./errors.js";
import {
  assertRemoteBriefFits,
  briefPointer,
  writeBriefFile,
  writeRemoteBriefFile,
} from "./hooks-brief.js";
import { withSpawnAttemptLock } from "./lock.js";
import {
  getReceipt,
  nextAttemptKey,
  type ReceiptActor,
  requestSha,
  reserveReceipt,
  resetReceipt,
  type SpawnReceipt,
  transitionReceipt,
} from "./receipts.js";
import {
  creationFence,
  isCommandGate,
  prepareAgentSpawn,
  rollbackSpawn,
  type SpawnAgentOptions,
  type SpawnedAgent,
  type StagedWorktree,
} from "./spawn.js";
import { FirstPromptUnknownError, resolveFirstTurn } from "./spawn-plugin.js";
import { pluginKindOf, refuseRemoteSpawnMux, remoteChannelOf } from "./spawn-remote.js";
import { hooksSendFields, recordSend } from "./transport.js";

export interface TaskSpawnRequest {
  /** The spawn itself (name, workstream, cli, worktree, ...). `onIdentity` is this module's. */
  spawn: Omit<SpawnAgentOptions, "onIdentity">;
  /** The task's local id, in `spawn.workstream`. */
  task: string;
  /** The attempt's name. Default: the task id. Stored as `manual:<key>`. */
  attempt?: string;
  /** The first prompt; also the task's pinned brief once it is delivered. */
  text: string;
  /** `text` is mu's generated one-line fallback, not an authored brief: pinned under
   *  `GENERATED_BRIEF_AUTHOR` so a later `--host` spawn can tell it from a real brief. */
  generated?: boolean;
  /** The action journal's mirror (src/agents/action-spawn.ts): called with the receipt after
   *  its identity and claim writes, and inside the `sending` write's own transaction. */
  onReceipt?: (rec: SpawnReceipt) => void;
  /** The action journal's creation boundary: called (synchronously) right before the spawn
   *  asks the mux (or a carrier) for this attempt's pane, so it can commit that first. */
  onPaneCreate?: () => void;
  /** False: the brief's text is unavailable (a tagged recovery whose brief reader failed). Only
   *  a reconcile runs, never a send, and a delivered attempt's brief stays `pending`. */
  pinBrief?: false;
}

/** The author of a pinned generated fallback brief (the structural marker: no text matching). */
export const GENERATED_BRIEF_AUTHOR = "mu (generated brief)";

export interface TaskSpawnOutcome {
  /** `sent`: delivered (now or by an earlier run). `unknown`: it may have landed; never resent. */
  state: "sent" | "unknown";
  /** True when a saved receipt answered and nothing new was spawned or sent. */
  replay: boolean;
  receipt: SpawnReceipt;
  /** The live agent of THIS attempt; absent when its identity is stale. */
  agent?: SpawnedAgent | AgentRow;
  /** The saved identity no longer holds: the agent was `deleted`, or the name now belongs to another `replaced` it. */
  stale?: "deleted" | "replaced";
  /** The send's own result; only on the run that sent. */
  send?: SendResult;
  /** On `unknown`: why (the error, or the replay probe's verdict). */
  reason?: string;
  /** A replay's one receipt probe, when it made one. */
  checked?: "accepted" | "not-accepted" | "unreachable";
  /** Whether the brief note was written, found, or could not be (reconciled on replay). */
  brief: "recorded" | "kept" | "pending";
}

/** A receipt's detail when its attempt's pane may survive: never reset or respawned while so. */
const NOT_PROVEN_GONE = "pane not proven gone: ";

/** A reserved attempt whose spawn may have made a pane it has no identity for. */
export const attemptNotProvenGone = (rec: SpawnReceipt): boolean =>
  rec.state === "reserved" && rec.detail?.startsWith(NOT_PROVEN_GONE) === true;

const manualKey = (req: TaskSpawnRequest): string => `manual:${req.attempt ?? req.task}`;

/** A tagged attempt's key: only its action (src/agents/action-spawn.ts) reaches it, never `--attempt`. */
export const actionAttemptKey = (actionId: string): string => `action:${actionId.toLowerCase()}`;

/**
 * Check up front that a remote hooks brief fits the host exec limit before spawning anything.
 */
async function checkRemoteHooksBrief(db: Db, req: TaskSpawnRequest): Promise<void> {
  const s = req.spawn;
  if (s.host === undefined || isCommandGate(s)) return;
  const kind = pluginKindOf(resolveHost(db, s.host));
  if (kind !== undefined && kind.caps.channel !== undefined) return;
  const cli = s.cli ?? "pi";
  if (!remoteChannelOf(await activeMux(), cli, s.command ?? cli).hooks) return;
  assertRemoteBriefFits(s.name, s.host, req.text);
}

/**
 * The executor's `auto:<n>` namespace (src/auto-attempt.ts reserves it and
 * charges the run). Guarded replay: the receipt must already be reserved, a
 * failed (or stale-identity) attempt is NEVER reset or reused (it throws
 * `SpawnAttemptFailedError`; the next attempt is a new key and a new charge),
 * and `guard` is asked before the pane exists (`spawn`) and again inside the
 * transaction just before the prompt is written (`send`): a throw there is an
 * unsent failure, rolled back like any other.
 */
export interface AutoAttemptRequest extends Omit<TaskSpawnRequest, "attempt"> {
  /** `auto:<n>`. */
  key: string;
  guard: (phase: "spawn" | "send") => void;
  /**
   * The attempt is an IN-PLACE retry of a live worker: an unsent failure marks
   * the receipt failed and nothing else. The worker, its claim and its worktree
   * are never released, killed or rolled back.
   */
  keepAgent?: boolean;
}

/** Errors raised BEFORE any byte of the prompt could have been written. */
export function definitelyUnsent(err: unknown): boolean {
  return (
    err instanceof LocalLoopHandbackError ||
    err instanceof AgentCtlUnreachableError ||
    err instanceof AgentExtensionOutdatedError ||
    err instanceof AgentEmptySendError ||
    err instanceof AgentFreshNeedsCtlError ||
    err instanceof AgentSendUnsupportedError ||
    err instanceof AgentSlashCommandUnsupportedError ||
    err instanceof AgentBusyError ||
    err instanceof AgentSendRefusedError ||
    // hooks: the gate read the pane and refused, or a steer was refused, before any paste.
    err instanceof AgentSendGateError ||
    err instanceof AgentSteerUnsupportedError ||
    // Another pi owns the socket now: refused before (or at) the dispatch.
    err instanceof AgentReplacedError ||
    // A pane that died WITH write evidence (a msgId) may have taken the prompt first.
    (err instanceof AgentPaneDeadError && err.msgId === undefined)
  );
}

/** INSERT `text` as the task's `brief` note unless it already has one. */
export async function pinBrief(
  db: Db,
  task: string,
  workstream: string,
  text: string,
  generated = false,
  actionContext?: ActionContext,
): Promise<"recorded" | "kept"> {
  // Resolve the author first: no await may sit between the check and the INSERT.
  const author = generated ? GENERATED_BRIEF_AUTHOR : await resolveActorIdentity();
  // One IMMEDIATE transaction takes the write lock before the check, so two
  // concurrent callers (in-process or separate CLIs) cannot both see "no brief".
  const recorded = withActionContext(db, actionContext, () =>
    db
      .transaction((): boolean => {
        if (selectTaskNotes(db, task, { workstream }).notes.some((n) => n.kind === "brief")) {
          return false;
        }
        addNote(db, task, text, { workstream, kind: "brief", author });
        return true;
      })
      .immediate(),
  );
  return recorded ? "recorded" : "kept";
}

/** Best-effort brief pin: a delivered prompt is never reported as failed over its note. */
async function tryPinBrief(
  db: Db,
  req: TaskSpawnRequest,
): Promise<"recorded" | "kept" | "pending"> {
  if (req.pinBrief === false) return "pending";
  try {
    return await pinBrief(
      db,
      req.task,
      req.spawn.workstream,
      req.text,
      req.generated === true,
      req.spawn.actionContext,
    );
  } catch {
    return "pending";
  }
}

/** The worktree this attempt's agent runs in, as rollbackSpawn needs it (registry row at its cwd). */
export function stagedOf(db: Db, row: AgentRow): StagedWorktree | undefined {
  // A remote worktree has no local registry row: the agent row carries host, path, base and repo.
  if (row.host !== null) {
    if (row.cwd === null || row.base === null || row.repo === null) return undefined;
    return {
      path: row.cwd,
      base: row.base,
      root: row.repo,
      createdAt: row.createdAt,
      incarnation: row.incarnation,
      host: row.host,
    };
  }
  const wt = row.cwd === null ? undefined : getWorktreeAt(db, row.cwd);
  if (wt === undefined || wt.agent !== row.name) return undefined;
  return {
    path: wt.path,
    base: wt.base,
    root: wt.root,
    createdAt: wt.createdAt,
    incarnation: row.incarnation,
  };
}

/** The agent now holding the saved name, when it IS the saved incarnation. */
export function savedIdentity(
  db: Db,
  rec: SpawnReceipt,
): { agent?: AgentRow; stale?: "deleted" | "replaced" } {
  const cur = getAgentForCleanup(db, rec.name, rec.workstream);
  if (cur === undefined) return { stale: "deleted" };
  // A receipt naming its placeholder's pane is that incarnation's too: its view came later (D8).
  const pane = cur.paneId === rec.paneId || (rec.paneId !== null && isPendingPaneId(rec.paneId));
  if (rec.agentId !== null && cur.incarnation === rec.agentId && pane) return { agent: cur };
  return { stale: "replaced" };
}

/**
 * Run (or replay) one task-bound spawn attempt. Throws before any effect for
 * a bad request (unknown task, owned task, slash text, busy or conflicting
 * attempt) and, after an UNSENT failure, the original error once its own
 * resources are cleaned up. A delivered or unknown outcome is returned.
 */
export function spawnForTask(
  db: Db,
  req: TaskSpawnRequest & { spawn: { actionContext: ActionContext } },
): Promise<TaggedSpawnOutcome>;
export function spawnForTask(
  db: Db,
  req: TaskSpawnRequest & { spawn: { actionContext?: undefined } },
): Promise<TaskSpawnOutcome>;
export function spawnForTask(
  db: Db,
  req: TaskSpawnRequest,
): Promise<TaskSpawnOutcome | TaggedSpawnOutcome>;
export async function spawnForTask(
  db: Db,
  req: TaskSpawnRequest,
): Promise<TaskSpawnOutcome | TaggedSpawnOutcome> {
  // A tagged attempt runs only under its action's lock and journal (spawnTagged): its answer
  // is the action receipt (src/agents/action-spawn.ts). Loaded at call time: action-spawn.ts
  // builds on this module.
  const actionContext = req.spawn.actionContext;
  if (actionContext !== undefined) {
    const { spawnForTaskTagged } = await import("./action-spawn.js");
    return spawnForTaskTagged(db, { ...req, spawn: { ...req.spawn, actionContext } });
  }
  return taskAttempt(db, req, manualKey(req));
}

/**
 * The task-bound attempt of a tagged spawn, keyed `action:<id>`: the same
 * journaled spawn, claim, rollback and first delivery as any manual attempt,
 * reachable only through its action (the caller holds the action lock and
 * owns the action receipt). Not an independently retryable attempt.
 */
export async function spawnForTaskAction(
  db: Db,
  req: TaskSpawnRequest & { spawn: { actionContext: ActionContext } },
): Promise<TaskSpawnOutcome> {
  return taskAttempt(db, req, actionAttemptKey(req.spawn.actionContext.actionId));
}

/**
 * A tagged attempt that may have written (`sending`/`unknown`): reconciled on its saved msgId
 * once, never respawned or resent. Undefined when it is in no such state.
 */
export async function reconcileTaskAction(
  db: Db,
  req: TaskSpawnRequest & { spawn: { actionContext: ActionContext } },
): Promise<TaskSpawnOutcome | undefined> {
  const taskId = taskIdFor(db, req.task, req.spawn.workstream);
  if (taskId === null) return undefined;
  const key = actionAttemptKey(req.spawn.actionContext.actionId);
  return withSpawnAttemptLock(
    db,
    taskId,
    key,
    async () => {
      const saved = getReceipt(db, taskId, key);
      if (saved?.state !== "sending" && saved?.state !== "unknown") return undefined;
      return reconcile(db, req, saved, savedIdentity(db, saved));
    },
    () => {
      throw new SpawnAttemptBusyError(req.task, key);
    },
  );
}

async function taskAttempt(db: Db, req: TaskSpawnRequest, key: string): Promise<TaskSpawnOutcome> {
  const ws = req.spawn.workstream;
  const taskId = taskIdFor(db, req.task, ws);
  if (taskId === null) throw new TaskNotFoundError(req.task, ws);
  // The text is a prompt, never a pi session command (those carry no receipt).
  if (req.text === "") throw new AgentEmptySendError(req.spawn.name, ws);
  if (parseSessionCommand(req.text) !== undefined || isSlashCommand(req.text)) {
    throw new AgentSlashCommandUnsupportedError(req.spawn.name, ws, req.text, []);
  }
  await checkRemoteHooksBrief(db, req);
  if (req.spawn.host !== undefined) await refuseRemoteSpawnMux(db, req.spawn);
  return withSpawnAttemptLock(
    db,
    taskId,
    key,
    () => run(db, req, taskId, key, undefined),
    () => {
      throw new SpawnAttemptBusyError(req.task, key);
    },
  );
}

/** Run or resume one reserved executor attempt (see {@link AutoAttemptRequest}). */
export async function spawnAutoAttempt(db: Db, req: AutoAttemptRequest): Promise<TaskSpawnOutcome> {
  const ws = req.spawn.workstream;
  const taskId = taskIdFor(db, req.task, ws);
  if (taskId === null) throw new TaskNotFoundError(req.task, ws);
  if (req.text === "") throw new AgentEmptySendError(req.spawn.name, ws);
  if (parseSessionCommand(req.text) !== undefined || isSlashCommand(req.text)) {
    throw new AgentSlashCommandUnsupportedError(req.spawn.name, ws, req.text, []);
  }
  if (req.spawn.host !== undefined) await refuseRemoteSpawnMux(db, req.spawn);
  // No brief cap before the lock: the attempt is reserved and charged, so an oversized remote
  // brief fails inside it, before the spawn (the receipt `failed`), never left `reserved`.
  return withSpawnAttemptLock(
    db,
    taskId,
    req.key,
    () => run(db, req, taskId, req.key, req.guard, req.keepAgent === true),
    () => {
      throw new SpawnAttemptBusyError(req.task, req.key);
    },
  );
}

async function run(
  db: Db,
  req: TaskSpawnRequest,
  taskId: number,
  key: string,
  guard: AutoAttemptRequest["guard"] | undefined,
  keep = false,
): Promise<TaskSpawnOutcome> {
  const ws = req.spawn.workstream;
  const sha = requestSha({
    name: req.spawn.name,
    nextFree: req.spawn.nextFree === true,
    text: req.text,
    host: req.spawn.host,
    mule: req.spawn.mule,
    root: req.spawn.root,
    from: req.spawn.from,
    fromRemote: req.spawn.fromRemote,
  });
  const saved = getReceipt(db, taskId, key);
  const auto = guard !== undefined;
  const failedAttempt = (why: string): never => {
    throw new SpawnAttemptFailedError(req.task, key, why);
  };
  if (saved === undefined) {
    if (auto) return failedAttempt("it was never reserved");
    return fresh(db, req, taskId, key, sha);
  }
  if (saved.state === "failed") {
    // Nothing was sent: a manual key may run again, with this request. An
    // executor attempt never does: its run was charged, the next one is new.
    if (auto) return failedAttempt(saved.detail ?? "it failed before anything was sent");
    return fresh(db, req, taskId, key, sha, true);
  }
  if (saved.requestSha !== sha) throw new SpawnReceiptConflictError(req.task, key, saved.name);
  const id = savedIdentity(db, saved);

  if (saved.state === "sent") {
    // A manual replay whose agent is gone is not a delivery: nothing runs for
    // it. Refuse (exit 4) with the key that starts again; never act under it.
    if (!auto && id.stale !== undefined) {
      throw new SpawnAttemptEndedError(
        req.task,
        key,
        saved.name,
        id.stale,
        nextAttemptKey(db, taskId, key),
      );
    }
    // An at-start start delivered before its view opened (a crash): the replay finishes the view.
    if (id.agent !== undefined && isPendingPaneId(id.agent.paneId)) {
      const first = await resolveFirstTurn(db, id.agent, saved.msgId);
      if (first?.state === "accepted") id.agent = first.agent;
    }
    const brief = await tryPinBrief(db, req);
    return {
      state: "sent",
      replay: true,
      receipt: getReceipt(db, taskId, key) ?? saved,
      ...(id.agent !== undefined ? { agent: id.agent } : {}),
      ...(id.stale !== undefined ? { stale: id.stale } : {}),
      brief,
    };
  }

  if (saved.state === "sending" || saved.state === "unknown") return reconcile(db, req, saved, id);

  // Its spawn may have made a pane it has no identity for: never a second spawn.
  if (attemptNotProvenGone(saved)) {
    const why = saved.detail ?? NOT_PROVEN_GONE;
    if (auto) return failedAttempt(why);
    throw new SpawnAttemptFailedError(req.task, key, why);
  }
  if (saved.state === "reserved" && auto) {
    // Nothing happened yet (the executor spawns `nextFree`, so a taken name is skipped).
    return drive(db, req, taskId, key, saved, await prepareAgentSpawn(db, req.spawn), guard, keep);
  }
  if (saved.state === "reserved") {
    // No identity journaled: a name that exists now is not provably ours.
    if (req.spawn.nextFree !== true && getAgentForCleanup(db, saved.name, ws) !== undefined) {
      throw new AgentExistsError(saved.name);
    }
    return fresh(db, req, taskId, key, sha, true, "reservation never reached a pane");
  }

  // pane | claimed: resume at the next step on the saved identity, or start over.
  if (id.agent === undefined) {
    const why = `saved agent ${saved.agentId ?? "?"} is ${id.stale ?? "gone"}; nothing was sent`;
    if (auto) {
      transitionReceipt(db, taskId, key, "unsent", { detail: why });
      return failedAttempt(why);
    }
    return fresh(db, req, taskId, key, sha, true, why);
  }
  return drive(db, req, taskId, key, saved, id.agent, guard, keep);
}

/** Reserve, then spawn and drive a brand new attempt (or a reset failed one). */
async function fresh(
  db: Db,
  req: TaskSpawnRequest,
  taskId: number,
  key: string,
  sha: string,
  reuse = false,
  unsent?: string,
): Promise<TaskSpawnOutcome> {
  const ws = req.spawn.workstream;
  const spawn = await prepareAgentSpawn(db, req.spawn);
  if (unsent !== undefined) transitionReceipt(db, taskId, key, "unsent", { detail: unsent });
  // Cheap refusals before any effect: someone else already owns the task.
  const task = getTask(db, req.task, ws);
  if (task === undefined) throw new TaskNotFoundError(req.task, ws);
  if (task.ownerId !== null) {
    throw new TaskAlreadyOwnedError(req.task, task.ownerName ?? "<unknown>");
  }
  if (task.status === "CLOSED") throw new SpawnTaskStateError(req.task, "is closed");
  const base = { name: req.spawn.name, requestSha: sha, msgId: newMsgId() };
  const rec = reuse
    ? resetReceipt(db, taskId, key, base)
    : reserveReceipt(db, { taskId, attemptKey: key, workstream: ws, ...base });
  req.onReceipt?.(rec);
  return drive(db, req, taskId, key, rec, spawn, undefined);
}

/** A delegate task's pi spawn keeps its session in {@link delegateSessionDir}. */
function delegateSession(
  db: Db,
  task: string,
  ws: string,
): Pick<SpawnAgentOptions, "piSessionDir"> {
  if (getTask(db, task, ws)?.kind !== "delegate") return {};
  return { piSessionDir: delegateSessionDir(db.name, ws, task) };
}

/**
 * Spawn (when `agent` is absent), claim (when not yet), send, journal. The
 * rollback try covers everything up to the moment the prompt may be written.
 */
async function drive(
  db: Db,
  req: TaskSpawnRequest,
  taskId: number,
  key: string,
  start: SpawnReceipt,
  startAgent: AgentRow | Awaited<ReturnType<typeof prepareAgentSpawn>>,
  guard: AutoAttemptRequest["guard"] | undefined,
  keep = false,
): Promise<TaskSpawnOutcome> {
  const resumed = typeof startAgent === "function" ? undefined : startAgent;
  const ws = req.spawn.workstream;
  // A tagged attempt's action, passed explicitly to every claim and release across its awaits.
  const actx =
    req.spawn.actionContext !== undefined ? { actionContext: req.spawn.actionContext } : {};
  // Before any effect: a refusal leaves the reservation as it is (resumable).
  if (resumed === undefined) guard?.("spawn");
  let rec = start;
  let agent: SpawnedAgent | AgentRow | undefined;
  let claimed = rec.state === "claimed";
  // A local loop stages a remote tree even without an explicit --worktree.
  const stagedFor = (row: AgentRow): StagedWorktree | undefined =>
    req.spawn.worktree === true || row.hostTransport === LOCAL_LOOP_TRANSPORT
      ? stagedOf(db, row)
      : undefined;
  let staged = resumed === undefined ? undefined : stagedFor(resumed);
  let sending = false;
  // spawnAgent rolls its own pane, row and worktree back when it throws.
  let spawnThrew = false;
  // hooks (spec D17): the pane as read before the pointer, and the pointer itself.
  let ready: HooksReadiness | undefined;
  let hooksText: string | undefined;
  // What the spawn's own rollback proved about its pane (spawnThrew).
  const fence = creationFence();

  const unsent = async (err: unknown): Promise<never> => {
    // A failed spawn's own rollback, else none asked for (a resumed or kept agent).
    let gone = fence.proven();
    // `keep`: a live worker's in-place retry. Its claim and pane are the worker's, not this attempt's.
    if (agent !== undefined && !spawnThrew && !keep) {
      const owned = agent.incarnation;
      // Only while the task is still owned by THIS incarnation (and not
      // closed): a claim committed before a crash is undone too, a task
      // someone else holds now is not touched.
      try {
        releaseTask(db, req.task, { workstream: ws, expectedOwnerId: owned, ...actx });
      } catch {
        // best-effort: a held task is left for `mu task release`
      }
      try {
        const rolled = await rollbackSpawn(
          db,
          agent.name,
          agent.paneId,
          staged,
          owned,
          ws,
          undefined,
          undefined,
          agent.paneIdentity,
          false,
          req.spawn.actionContext,
        );
        gone = rolled.gone;
      } catch {
        gone = false; // best-effort, as in spawnAgent's own rollback: not proven
      }
    }
    // Not `failed` while the pane may live: a retry would spawn a second worker. From
    // `sending` it is unknown (frozen); before it, the receipt stays where it is: a retry resumes
    // on its kept identity, and one with none refuses (attemptNotProvenGone).
    if (!gone) {
      const why = `${NOT_PROVEN_GONE}${err instanceof Error ? err.message : String(err)}; once it is: mu agent close ${agent?.name ?? req.spawn.name} -w ${ws}`;
      try {
        const now = getReceipt(db, taskId, key);
        transitionReceipt(db, taskId, key, now?.state === "sending" ? "unknown" : "note", {
          detail: why,
        });
      } catch {
        // the original error matters more
      }
      throw err;
    }
    // Atomically mark the receipt unsent AND release the retry's error mark so a crash
    // between the two writes can never leave the original failure permanently acknowledged.
    try {
      db.transaction(() => {
        transitionReceipt(db, taskId, key, "unsent", {
          detail: err instanceof Error ? err.message : String(err),
        });
        if (keep && agent !== undefined) {
          clearErrorAck(db, { paneId: agent.paneId, identity: agent.paneIdentity ?? null });
        }
      }).immediate();
    } catch {
      // the original error matters more
    }
    throw err;
  };

  /** Claim the task for `target`, once: its registry id owns it from here. */
  const claim = async (target: AgentRow): Promise<void> => {
    if (claimed) return;
    await claimTask(db, req.task, {
      workstream: ws,
      agentName: target.name,
      expectedAgentId: target.incarnation,
      ...actx,
    });
    claimed = true;
    rec = transitionReceipt(db, taskId, key, "claim");
    req.onReceipt?.(rec);
  };
  // One immediate transaction right before the write (no await inside):
  // the delivery targets the SAVED registry id + pane, never whatever holds
  // the name now, and only while the claim is still this agent's and the
  // task still open (a resume from 'claimed' trusts no earlier view).
  // 'sending' is journaled BEFORE the write: from here a crash means "may have landed".
  const journal = (target: AgentRow): AgentRow => {
    req.spawn.signal?.throwIfAborted(); // the last point an abort still rolls back
    const checked = db
      .transaction((): { row: AgentRow; rec: SpawnReceipt } => {
        const now = getAgentForCleanup(db, target.name, ws);
        if (
          now === undefined ||
          now.incarnation !== target.incarnation ||
          now.paneId !== target.paneId
        ) {
          throw new AgentReplacedError(target.name, ws, "sent to");
        }
        guard?.("send");
        const t = getTask(db, req.task, ws);
        if (t === undefined) throw new TaskNotFoundError(req.task, ws);
        if (t.status === "CLOSED") throw new SpawnTaskStateError(req.task, "was closed");
        if (t.ownerId !== now.incarnation) {
          if (t.ownerId !== null) {
            throw new TaskAlreadyOwnedError(req.task, t.ownerName ?? "<unknown>");
          }
          throw new SpawnTaskStateError(req.task, `is no longer claimed by ${now.name}`);
        }
        const transport = agentChannel(channelTarget(db, now)).name;
        // The brief file was written for a hooks agent above; a channel that changed
        // since (it cannot: the row is the same incarnation) never pastes unprepared.
        if ((transport === "hooks") !== (hooksText !== undefined)) {
          throw new AgentReplacedError(now.name, ws, "sent to");
        }
        // hooks: what the readiness read is the baseline a replay confirms the run against.
        const journaled = transitionReceipt(db, taskId, key, "send", {
          transport,
          ...(ready !== undefined ? { incarnation: ready.sessionId, runs: ready.runCount } : {}),
        });
        // The action's own `sending` and msgId commit with it, before the write.
        req.onReceipt?.(journaled);
        return { row: now, rec: journaled };
      })
      .immediate();
    rec = checked.rec;
    sending = true;
    return checked.row;
  };
  // An at-start plugin kind (plugins spec D8 G1): the claim and `sending` on its placeholder,
  // then job.start is the write, carrying the receipt's msgId.
  const firstTurn: NonNullable<SpawnAgentOptions["firstTurn"]> = {
    msgId: rec.msgId,
    begin: async (p) => {
      agent = p;
      await claim(p);
      journal(p);
    },
    delivered: (b) => {
      firstDelivered = true;
      rec = transitionReceipt(db, taskId, key, "delivered", {
        detail: null,
        runs: b.runs,
        ...(b.incarnation !== undefined ? { incarnation: b.incarnation } : {}),
      });
    },
    undo: (p) => {
      try {
        releaseTask(db, req.task, { workstream: ws, expectedOwnerId: p.incarnation, ...actx });
      } catch {
        // best-effort: a held task is left for `mu task release`
      }
    },
  };
  /** The at-start start's delivery: set when job.start carried the prompt. */
  let firstSent: SendResult | undefined;
  /** job.start answered with the prompt: from here the attempt is sent, never failed. */
  let firstDelivered = false;

  let row: AgentRow;
  try {
    if (typeof startAgent === "function") {
      // An executor attempt's oversized remote brief: nothing is spawned for it.
      await checkRemoteHooksBrief(db, req);
      spawnThrew = true;
      const spawned = await startAgent({
        ...delegateSession(db, req.task, ws),
        firstPrompt: req.text,
        firstTurn,
        ...fence.hooks,
        onPaneCreate: () => {
          fence.hooks.onPaneCreate();
          req.onPaneCreate?.();
        },
        onIdentity: (r) => {
          // Monotone (plugins spec D8): a view finalized after `sending` only repoints the pane.
          rec = transitionReceipt(db, taskId, key, rec.state === "reserved" ? "pane" : "repoint", {
            name: r.name,
            agentId: r.incarnation,
            paneId: r.paneId,
          });
          req.onReceipt?.(rec);
          staged = stagedFor(r);
          agent = r;
        },
      });
      agent = spawned;
      spawnThrew = false;
      firstSent = spawned.firstSend;
      // The pane runs without its crew tags: the receipt keeps the warning (`mu agent retag`).
      if (spawned.tagWarning !== undefined) {
        rec = transitionReceipt(db, taskId, key, "note", { warning: spawned.tagWarning });
      }
      // The pi this spawn's handshake saw: every send below is bound to it.
      if (spawned.ctlIncarnation !== undefined) {
        rec = transitionReceipt(db, taskId, key, "note", { incarnation: spawned.ctlIncarnation });
      }
      // The pane is up but cannot take (or confirm) a prompt: nothing was sent.
      if (spawned.ctl === "missing" || spawned.ctl === "refused") {
        throw new AgentCtlUnreachableError(
          spawned.name,
          ws,
          spawned.ctlSocket,
          spawned.ctl,
          remoteLoopHost(spawned),
          spawned.ctlPane,
        );
      }
      if (spawned.trustDialog === true) throw new SpawnTrustDialogError(spawned.name);
    } else {
      agent = startAgent;
    }
    const target = agent;
    if (firstSent !== undefined) row = target;
    else {
      await claim(target);
      // hooks: the harness's hello, then the brief file. Both before `sending`: a
      // failure here is unsent, and a replay writes the same bytes again. A remote
      // worker's file is written on its host, in its remote cwd (spec D17).
      const hooksTarget = channelTarget(db, target);
      if (agentChannel(hooksTarget).name === "hooks") {
        const t = hooksTarget.agent;
        if (t.cwd === null) {
          const why = say("agent.task_brief_hooks", t.name);
          throw new AgentSendUnsupportedError(t.name, ws, t.cli, why);
        }
        ready = await awaitHooksSession(hooksTarget);
        const file =
          t.host !== null
            ? await writeRemoteBriefFile(db, t.host, t.cwd, t.name, ws, key, req.text)
            : writeBriefFile(t.cwd, t.name, key, req.text);
        hooksText = briefPointer(file);
      }
      row = journal(target);
    }
  } catch (err) {
    // The start carrying the prompt has no answer: kept, like any unknown write (D8 G1b).
    if (firstDelivered) {
      // Sent, then its job was stopped by the spawn's rollback: the attempt ended, never unsent.
      const why = err instanceof Error ? err.message : String(err);
      transitionReceipt(db, taskId, key, "note", {
        detail: `delivered; its job was then stopped: ${why}`,
      });
      throw err;
    }
    if (err instanceof FirstPromptUnknownError) {
      const reason = err.message;
      const unknownRec = transitionReceipt(db, taskId, key, "unknown", { detail: reason });
      return {
        state: "unknown",
        replay: false,
        receipt: unknownRec,
        agent,
        reason,
        brief: "pending",
      };
    }
    return unsent(err);
  }

  // ── the write ──
  let undelivered: string | undefined;
  let sent: SendResult;
  const onUndelivered = (w: { message: string }): void => {
    undelivered = w.message;
  };
  const at = new Date();
  try {
    sent =
      firstSent ??
      (hooksText !== undefined
        ? // A just-launched worker has no turn to wait for, and a first-prompt harness
          // (codex, muse) no turn row yet: the gate's unknown is expected, never a
          // dialog (a dialog is refused even so). An in-place retry is gated as usual.
          // A fresh spawn's pointer is its first prompt: a first-prompt harness's ack gets
          // MU_FIRST_SEND_ACK_MS.
          await deliver(channelTarget(db, row), hooksText, {
            force: !keep,
            ...(keep ? {} : { firstPrompt: true }),
            onUndelivered,
          })
        : await deliver(channelTarget(db, row), req.text, {
            msgId: rec.msgId,
            ...(rec.incarnation !== null ? { expectIncarnation: rec.incarnation } : {}),
            onUndelivered,
          }));
  } catch (err) {
    if (sending && definitelyUnsent(err)) return unsent(err);
    const reason = err instanceof Error ? err.message : String(err);
    const inc = (err as { incarnation?: unknown }).incarnation;
    // Keep the pane, the claim and the receipt: the prompt may be running.
    const unknownRec = transitionReceipt(db, taskId, key, "unknown", {
      detail: reason,
      ...(typeof inc === "string" ? { incarnation: inc } : {}),
    });
    return {
      state: "unknown",
      replay: false,
      receipt: unknownRec,
      agent: agent,
      reason,
      brief: "pending",
    };
  }
  if (undelivered !== undefined) {
    // A paste that looked calm but never registered: not provably sent.
    const unknownRec = transitionReceipt(db, taskId, key, "unknown", { detail: undelivered });
    return {
      state: "unknown",
      replay: false,
      receipt: unknownRec,
      agent,
      reason: undelivered,
      brief: "pending",
    };
  }

  // ── delivered: nothing below may fail the attempt ──
  // The run baseline the channel reports: ctl's runs and incarnation; on hooks the
  // confirmed paste's (turns settled before its run, its session).
  const baseline =
    firstSent !== undefined
      ? {
          runs: firstSent.runs ?? 0,
          ...(firstSent.incarnation !== undefined ? { incarnation: firstSent.incarnation } : {}),
        }
      : sentRun(sent, db)?.baseline;
  try {
    // An at-start start sent it already (`delivered`): the baseline is only noted.
    rec = transitionReceipt(db, taskId, key, rec.state === "sent" ? "note" : "delivered", {
      detail: null,
      ...(baseline?.incarnation !== undefined ? { incarnation: baseline.incarnation } : {}),
      ...(baseline !== undefined ? { runs: baseline.runs } : {}),
    });
  } catch {
    // stays 'sending': a replay asks the extension and records it
  }
  try {
    recordSend(
      db,
      row,
      "plain",
      Buffer.byteLength(hooksText ?? req.text),
      {
        transport: sent.transport,
        state: sent.state,
        since: sent.since,
        // job.start's own delivery carried no time taken before its paste.
        ...(firstSent === undefined ? hooksSendFields(sent, at) : {}),
      },
      await resolveActorIdentity(),
    );
  } catch {
    // the audit line is best-effort once delivered
  }
  const brief = await tryPinBrief(db, req);
  return { state: "sent", replay: false, receipt: rec, agent: agent ?? row, send: sent, brief };
}

/** A `sending`/`unknown` receipt: ask the extension ONCE about the saved msgId; never resend. */
async function reconcile(
  db: Db,
  req: TaskSpawnRequest,
  saved: SpawnReceipt,
  id: { agent?: AgentRow; stale?: "deleted" | "replaced" },
): Promise<TaskSpawnOutcome> {
  const stay = (reason: string, checked?: TaskSpawnOutcome["checked"]): TaskSpawnOutcome => {
    const rec =
      saved.state === "unknown"
        ? saved
        : transitionReceipt(db, saved.taskId, saved.attemptKey, "unknown", { detail: reason });
    return {
      state: "unknown",
      replay: true,
      receipt: rec,
      ...(id.agent !== undefined ? { agent: id.agent } : {}),
      ...(id.stale !== undefined ? { stale: id.stale } : {}),
      reason,
      ...(checked !== undefined ? { checked } : {}),
      brief: "pending",
    };
  };
  if (id.agent === undefined) return stay(`the sending agent is ${id.stale ?? "gone"}`);
  // An at-start kind's first prompt went with job.start: resolved by its rule-table row (D8 G1a).
  const first = await resolveFirstTurn(db, id.agent, saved.msgId);
  // Its spawn still runs in another process: this replay only reads (D8 owner-only rule).
  if (first?.state === "held") return held(saved, id, first.reason);
  if (first?.state === "unreachable") return stay(first.reason, "unreachable");
  if (first?.state === "never") return neverStarted(db, req, saved, id.agent, first.actor);
  if (first?.state === "accepted") {
    const event = saved.state === "sent" ? "repoint" : "confirm";
    const rec = transitionReceipt(
      db,
      saved.taskId,
      saved.attemptKey,
      event,
      {
        ...(event === "confirm" ? { detail: null } : {}),
        agentId: first.agent.incarnation,
        paneId: first.agent.paneId,
        ...(event === "confirm" ? { runs: first.runs } : {}),
        ...(first.incarnation !== undefined && event === "confirm"
          ? { incarnation: first.incarnation }
          : {}),
      },
      first.actor,
    );
    const brief = await tryPinBrief(db, req);
    return {
      state: "sent",
      replay: true,
      receipt: rec,
      agent: first.agent,
      checked: "accepted",
      brief,
    };
  }
  // An unresolved plugin delivery: its rule-table row decides (plugins spec D4 "Who triggers").
  const resolved = await checkDelivery(db, id.agent.incarnation, saved.msgId);
  // Else the channel's receipt decides how a replay asks (plugins spec D4, D12).
  const receipt = channelNamed(saved.transport, db)?.caps.receipt ?? "none";
  if (resolved === undefined && receipt === "acknowledged")
    return reconcileHooks(db, req, saved, id.agent, stay);
  if (resolved === undefined && receipt === "none")
    return stay("the send went through the pane: no receipt to ask");
  const target = channelTarget(db, id.agent);
  const check = resolved ?? (await agentChannel(target).receipt(target, saved.msgId));
  if (check.state !== "accepted") {
    return stay(
      check.state === "unreachable"
        ? check.reason
        : "the extension does not remember the id (it keeps the last 64): still unknown, never unsent",
      check.state,
    );
  }
  const rec = transitionReceipt(db, saved.taskId, saved.attemptKey, "confirm", {
    ...(check.incarnation !== undefined ? { incarnation: check.incarnation } : {}),
    ...(check.runs !== undefined ? { runs: check.runs } : {}),
  });
  const brief = await tryPinBrief(db, req);
  return { state: "sent", replay: true, receipt: rec, agent: id.agent, checked: "accepted", brief };
}

/**
 * Whether `msgId` to `agent` is proven accepted, asked as a replay asks (never a resend): an
 * at-start kind's job.start (the carrier's job.lookup), an unresolved plugin delivery (its rule
 * table), else the channel's exact receipt. A tagged taskless spawn's recovery (action-spawn.ts).
 */
export async function deliveryAccepted(
  db: Db,
  agent: AgentRow,
  msgId: string,
  transport: string | null,
): Promise<boolean> {
  const unreachable = { state: "unreachable" as const };
  const first = await resolveFirstTurn(db, agent, msgId).catch(() => unreachable);
  if (first !== undefined) return first.state === "accepted";
  const resolved = await checkDelivery(db, agent.incarnation, msgId).catch(() => unreachable);
  if (resolved !== undefined) return resolved.state === "accepted";
  if (channelNamed(transport, db)?.caps.receipt !== "exact") return false;
  const t = channelTarget(db, agent);
  const check = await agentChannel(t)
    .receipt(t, msgId)
    .catch(() => unreachable);
  return check.state === "accepted";
}

/** A replay while the at-start spawn that created the job still runs: unknown, nothing written. */
function held(
  saved: SpawnReceipt,
  id: { agent?: AgentRow; stale?: "deleted" | "replaced" },
  reason: string,
): TaskSpawnOutcome {
  return {
    state: "unknown",
    replay: true,
    receipt: saved,
    ...(id.agent !== undefined ? { agent: id.agent } : {}),
    reason,
    checked: "unreachable",
    brief: "pending",
  };
}

/**
 * A replay whose at-start job.start lookup proved never happened (D4): nothing was sent. The
 * claim goes back, the placeholder, its job record and its tree are rolled back, and the
 * attempt fails; a manual key runs again from scratch.
 */
async function neverStarted(
  db: Db,
  req: TaskSpawnRequest,
  saved: SpawnReceipt,
  agent: AgentRow,
  actor: ReceiptActor,
): Promise<never> {
  const ws = req.spawn.workstream;
  try {
    releaseTask(db, req.task, {
      workstream: ws,
      expectedOwnerId: agent.incarnation,
      ...(req.spawn.actionContext !== undefined ? { actionContext: req.spawn.actionContext } : {}),
    });
  } catch {
    // best-effort: a held task is left for `mu task release`
  }
  const why = "its job.start never happened (lookup proved it); nothing was sent";
  const job = getCarrierJobByName(db, ws, agent.name);
  const carrier = job === undefined ? undefined : { token: job.token };
  await rollbackSpawn(
    db,
    agent.name,
    undefined,
    stagedOf(db, agent),
    agent.incarnation,
    ws,
    undefined,
    carrier,
    undefined,
    false,
    req.spawn.actionContext,
  );
  transitionReceipt(db, saved.taskId, saved.attemptKey, "never", { detail: why }, actor);
  throw new SpawnAttemptFailedError(req.task, saved.attemptKey, why);
}

/**
 * The replay of an `acknowledged` receipt, hooks's (spec D17): no msgId to ask, so read the
 * agent's pane (its OSC record and settled turns) for a run past the receipt's baseline (its `session_id` and
 * `run_count` before the pointer). One promotes the receipt to `sent` and pins
 * the brief; none (or an unreadable pane) stays `unknown`. Never re-pastes.
 */
async function reconcileHooks(
  db: Db,
  req: TaskSpawnRequest,
  saved: SpawnReceipt,
  agent: AgentRow,
  stay: (reason: string, checked?: TaskSpawnOutcome["checked"]) => TaskSpawnOutcome,
): Promise<TaskSpawnOutcome> {
  const ran = await hooksRunSince(channelTarget(db, agent), {
    sessionId: saved.incarnation,
    runCount: saved.runs,
  });
  if (ran.state === "unreachable") return stay(ran.reason, "unreachable");
  if (ran.state === "none") {
    return stay(say("agent.task_brief_hooks_unseen", agent.name), "not-accepted");
  }
  const rec = transitionReceipt(db, saved.taskId, saved.attemptKey, "confirm", {
    detail: null,
    runs: ran.runs,
    ...(ran.sessionId !== null ? { incarnation: ran.sessionId } : {}),
  });
  const brief = await tryPinBrief(db, req);
  return { state: "sent", replay: true, receipt: rec, agent, checked: "accepted", brief };
}
