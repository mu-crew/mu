// mu — the tagged `agent spawn` (slice 4 §1): ONE journal in `action_receipts`
// for taskless and task-bound spawns, held under the action lock for the
// whole attempt (src/action-receipts.ts).
//
// Taskless. Sub-phases, each journaled BEFORE the effect it precedes:
//   pending/reserved  the request and the first msgId; nothing created. A
//                     retry (the creator died) resets and runs; a dead
//                     staging is reclaimed by the spawn's own preflight.
//   pending/spawned   launch intent, then the registry identity (name, id,
//                     pane, pane birth) as soon as the spawn reports it. A
//                     retry cleans up only THIS identity (rollbackSpawn's
//                     incarnation and pane-birth fences) and resets once the
//                     pane is proven gone. No identity reported: pending with
//                     recovery detail (a missing callback is no proof). A
//                     failed spawn whose pane may exist with no identity to
//                     clean it up by (an unusable birth line, or ANY failure
//                     once the mux was asked, e.g. a nonzero tmux hook) is
//                     `unknown`.
//   pending/sending   target, transport and msgId before the first write. A
//                     retry probes the saved msgId once: accepted finishes
//                     it; anything else is `unknown`. Never resent, never a
//                     replacement spawn.
//   failed            proved unsent and rolled back: no pane was asked for, or
//                     the rollback proved it gone. A same-hash retry resets.
//   done              returned as saved, without looking at any live row.
//
// Task-bound. The same spawn, claim, rollback and first-delivery primitives
// as `--task` (task-spawn.ts), as the attempt `action:<id>` that only this
// action reaches; the action receipt mirrors its phase and outcome, its
// `sending` and msgId in the attempt's own `sending` transaction. An attempt
// that may have written is only ever reconciled (never respawned or resent),
// before the implicit brief is looked at. Its creation boundary (`spawned`) is
// committed on the action receipt right before the mux is asked for the pane:
// a recovery that finds it with no identity reported is pending, never a
// second spawn.
//
// The public SDK (`spawnAgent` / `spawnForTask` with an `actionContext`)
// answers with the action receipt itself: a replay needs no live row.

import type { ActionContext } from "../action-context.js";
import {
  ActionConflictError,
  ActionPendingError,
  type ActionReceipt,
  type ActionReceiptRow,
  actionRequestSha,
  insertActionReceipt,
  normalizeActionContext,
  OMITTED,
  publicReceipt,
  readActionReceiptRow,
  sha256,
  updateActionReceipt,
  withActionLock,
} from "../action-receipts.js";
import { type AgentRow, getAgentForCleanup, sendToAgent } from "../agents.js";
import { agentChannel, channelTarget, newMsgId } from "../channels/index.js";
import type { SendResult } from "../channels/types.js";
import type { Db } from "../db.js";
import { remoteLoopHost } from "../hosts.js";
import { taskIdFor } from "../tasks.js";
import { AgentCtlUnreachableError, SpawnTrustDialogError } from "./errors.js";
import { getReceipt, type SpawnReceipt } from "./receipts.js";
import {
  creationFence,
  prepareAgentSpawn,
  rollbackSpawn,
  type SpawnAgentOptions,
  type SpawnedAgent,
} from "./spawn.js";
import { FirstPromptUnknownError } from "./spawn-plugin.js";
import {
  actionAttemptKey,
  attemptNotProvenGone,
  definitelyUnsent,
  deliveryAccepted,
  reconcileTaskAction,
  spawnForTaskAction,
  stagedOf,
  type TaskSpawnOutcome,
  type TaskSpawnRequest,
} from "./task-spawn.js";

/** The spawn hooks a tagged spawn's journal owns: never the caller's. */
type JournalHooks = "onIdentity" | "firstPrompt" | "firstTurn" | "onPaneCreate" | "onRollback";

export interface TaggedSpawnRequest {
  /** The spawn, tagged. Its journal hooks ({@link JournalHooks}) are this module's. */
  spawn: Omit<SpawnAgentOptions, JournalHooks> & {
    actionContext: ActionContext;
  };
  /** Bind the spawn to this task (its local id, in `spawn.workstream`). */
  task?: string;
  /** The first prompt. Absent: no prompt (taskless) or the task's derived brief (`brief`). */
  text?: string;
  /** With `task` and no `text`: derive the brief, only once a new attempt needs it. */
  brief?: () => { text: string; generated: boolean };
}

export interface TaggedSpawnOutcome {
  actionReceipt: ActionReceipt;
  /** A saved receipt answered (or a recovery finished it): nothing new was spawned or sent. */
  replayed: boolean;
  /** The agent of this run; absent on a replay. */
  agent?: SpawnedAgent | AgentRow;
  /** The send's own result; only on the run that sent. */
  send?: SendResult;
  /** A task-bound run's attempt outcome. */
  task?: TaskSpawnOutcome;
}

const VERB = "agent.spawn" as const;

/** The request's identity: every semantic option, omitted ones marked; never the signal. */
function requestOf(req: TaggedSpawnRequest): unknown {
  const s = req.spawn;
  const opt = (v: unknown) => (v === undefined ? OMITTED : v);
  return {
    name: s.name,
    workstream: s.workstream,
    cli: opt(s.cli),
    command: opt(s.command),
    tab: opt(s.tab),
    role: opt(s.role),
    cwd: opt(s.cwd),
    tmuxSession: opt(s.tmuxSession),
    worktree: opt(s.worktree),
    from: opt(s.from),
    root: opt(s.root),
    host: opt(s.host),
    mule: opt(s.mule),
    ctl: opt(s.ctl),
    nextFree: opt(s.nextFree),
    piSessionDir: opt(s.piSessionDir),
    orchestrator: opt(s.orchestrator),
    model: opt(s.model),
    task: opt(req.task),
    // An implicit brief hashes as omitted; its digest is checked separately.
    text: opt(req.text),
  };
}

/**
 * Run (or replay, or recover) one tagged spawn. Returns `done` and `unknown`
 * outcomes; throws `ActionConflictError` (another request under the id),
 * `ActionBusyError` (another live caller), `ActionPendingError` (an outcome not
 * yet established; nothing done) or, after a proved-unsent failure that is
 * rolled back (`failed`), the original error. A failed spawn whose pane may
 * survive with no identity to clean it up by is journaled `unknown`, then its
 * error is thrown.
 */
export async function spawnTagged(db: Db, req: TaggedSpawnRequest): Promise<TaggedSpawnOutcome> {
  const context = normalizeActionContext(req.spawn.actionContext);
  const r: TaggedSpawnRequest = { ...req, spawn: { ...req.spawn, actionContext: context } };
  const target = `${r.spawn.workstream}/${r.spawn.name}`;
  if (r.task !== undefined && r.text === undefined && r.brief === undefined) {
    throw new Error("a tagged task spawn needs its text or a brief");
  }
  const sha = actionRequestSha(VERB, target, context, requestOf(r));
  const id = context.actionId;
  return withActionLock(db, id, async () => {
    const saved = readActionReceiptRow(db, id);
    if (saved !== undefined && saved.requestSha !== sha) {
      throw new ActionConflictError(
        id,
        "this id was used for another request",
        publicReceipt(saved),
      );
    }
    if (saved?.state === "done") return { actionReceipt: publicReceipt(saved), replayed: true };
    const j = new Journal(db, context, target, sha);
    return r.task !== undefined ? taskBound(db, r, r.task, j, saved) : taskless(db, r, j, saved);
  });
}

/** The receipt of one action, written step by step (each an autocommit before its effect). */
class Journal {
  constructor(
    readonly db: Db,
    readonly context: ActionContext,
    readonly target: string,
    readonly sha: string,
  ) {}
  get id(): string {
    return this.context.actionId;
  }
  insert(msgId: string | null, evidence: Record<string, unknown> | null): ActionReceiptRow {
    return insertActionReceipt(this.db, {
      context: this.context,
      verb: VERB,
      target: this.target,
      requestSha: this.sha,
      state: "pending",
      phase: "reserved",
      msgId,
      evidence,
    });
  }
  patch(p: Parameters<typeof updateActionReceipt>[2]): ActionReceiptRow {
    return updateActionReceipt(this.db, this.id, p);
  }
  /** Back to `pending/reserved` with no identity and a fresh per-attempt msgId. */
  reset(prompt: boolean): ActionReceiptRow {
    return this.patch({
      state: "pending",
      phase: "reserved",
      result: null,
      errorCode: null,
      agentKey: null,
      agentId: null,
      paneId: null,
      paneIdentity: null,
      transport: null,
      msgId: prompt ? newMsgId() : null,
    });
  }
  finish(
    state: "done" | "unknown",
    agent: { key: string; id: number } | null,
    delivery: "not-requested" | "sent" | "unknown",
    errorCode: string | null = null,
  ): ActionReceiptRow {
    return this.patch({
      state,
      phase: state === "done" ? null : "sending",
      errorCode,
      result:
        agent === null
          ? null
          : {
              kind: "spawn",
              agent: agent.key as `${string}/${string}`,
              agentId: agent.id,
              delivery,
            },
    });
  }
  failed(err: unknown): ActionReceiptRow {
    return this.patch({ state: "failed", phase: null, result: null, errorCode: errName(err) });
  }
  pending(detail: string, phase: "reserved" | "spawned" | "sending"): never {
    const row = this.patch({ state: "pending", phase });
    throw new ActionPendingError(this.id, detail, publicReceipt(row));
  }
}

const errName = (err: unknown): string => (err instanceof Error ? err.name : "Error");

/** `<ws>/<name>` → its halves. */
function splitKey(key: string): { ws: string; name: string } {
  const slash = key.indexOf("/");
  return { ws: key.slice(0, slash), name: key.slice(slash + 1) };
}

/** The agent holding the saved name when it IS the saved incarnation. */
function savedAgent(db: Db, row: ActionReceiptRow): AgentRow | undefined {
  if (row.agentKey === null || row.agentId === null) return undefined;
  const { ws, name } = splitKey(row.agentKey);
  const cur = getAgentForCleanup(db, name, ws);
  return cur !== undefined && cur.incarnation === row.agentId ? cur : undefined;
}

// ─── taskless ───────────────────────────────────────────────────────

async function taskless(
  db: Db,
  req: TaggedSpawnRequest,
  j: Journal,
  saved: ActionReceiptRow | undefined,
): Promise<TaggedSpawnOutcome> {
  const prompt = req.text;
  if (saved === undefined) {
    j.insert(prompt !== undefined ? newMsgId() : null, null);
  } else if (
    saved.state === "unknown" ||
    (saved.state === "pending" && saved.phase === "sending")
  ) {
    return probe(db, j, saved);
  } else if (saved.state === "pending" && saved.phase === "spawned") {
    await cleanupSpawned(db, req, j, saved);
    j.reset(prompt !== undefined);
  } else {
    // pending/reserved (nothing was created) or failed (proved unsent, rolled back).
    j.reset(prompt !== undefined);
  }
  return freshTaskless(db, req, j);
}

/**
 * `sending` or `unknown`: ask about the saved msgId once (the evidence a task replay asks,
 * carrier job.lookup included); accepted finishes it, anything else is unknown. Never resent.
 */
async function probe(db: Db, j: Journal, saved: ActionReceiptRow): Promise<TaggedSpawnOutcome> {
  const agent = savedAgent(db, saved);
  const ident =
    saved.agentKey !== null && saved.agentId !== null
      ? { key: saved.agentKey, id: saved.agentId }
      : null;
  if (
    agent !== undefined &&
    saved.msgId !== null &&
    ident !== null &&
    (await deliveryAccepted(db, agent, saved.msgId, saved.transport))
  ) {
    return { actionReceipt: publicReceipt(j.finish("done", ident, "sent")), replayed: true };
  }
  // Still unknown: the error that froze it stays on the receipt.
  return {
    actionReceipt: publicReceipt(j.finish("unknown", ident, "unknown", saved.errorCode)),
    replayed: true,
  };
}

/**
 * `spawned` before any `sending`: undo only this attempt's pane, row and tree,
 * fenced by its incarnation and pane birth (never a namesake). Throws
 * ActionPendingError when its identity was never reported or its pane is not
 * proven gone.
 */
async function cleanupSpawned(
  db: Db,
  req: TaggedSpawnRequest,
  j: Journal,
  saved: ActionReceiptRow,
): Promise<void> {
  if (saved.agentId === null || saved.agentKey === null) {
    j.pending(
      "its creation request has no reported identity (a pane may exist): check the workstream's panes and close any leftover, then retry",
      "spawned",
    );
  }
  const { ws, name } = splitKey(saved.agentKey ?? j.target);
  const owned = saved.agentId ?? undefined;
  const ours = savedAgent(db, saved);
  const staged =
    ours !== undefined && (req.spawn.worktree === true || req.spawn.mule !== undefined)
      ? stagedOf(db, ours)
      : undefined;
  const rolled = await rollbackSpawn(
    db,
    name,
    saved.paneId ?? undefined,
    staged,
    owned,
    ws,
    undefined,
    undefined,
    saved.paneIdentity,
    false,
    j.context,
  );
  if (!rolled.gone || savedAgent(db, saved) !== undefined) {
    j.pending(
      `its pane ${saved.paneId ?? "?"} is not proven gone; once it is: mu agent close ${name} -w ${ws}`,
      "spawned",
    );
  }
}

async function freshTaskless(
  db: Db,
  req: TaggedSpawnRequest,
  j: Journal,
): Promise<TaggedSpawnOutcome> {
  const prompt = req.text;
  const ws = req.spawn.workstream;
  const prepared = await prepareAgentSpawn(db, req.spawn);
  let rec = j.patch({ phase: "spawned" }); // launch intent, before the creation boundary
  let agent: AgentRow | undefined;
  let sending = false;
  let delivered = false;
  const ident = (): { key: string; id: number } | null =>
    agent === undefined ? null : { key: `${ws}/${agent.name}`, id: agent.incarnation };
  // The identity too: an at-start kind's placeholder reaches `sending` before any onIdentity.
  const journalSending = (row: AgentRow): void => {
    rec = j.patch({
      phase: "sending",
      agentKey: `${ws}/${row.name}`,
      agentId: row.incarnation,
      paneId: row.paneId,
      paneIdentity: row.paneIdentity ?? null,
      transport: agentChannel(channelTarget(db, row)).name,
    });
    sending = true;
  };
  const fence = creationFence();
  const msgId = rec.msgId ?? newMsgId();
  let spawned: SpawnedAgent;
  try {
    spawned = await prepared({
      ...(prompt !== undefined
        ? {
            firstPrompt: prompt,
            firstTurn: {
              msgId,
              begin: async (p: AgentRow) => {
                agent = p;
                journalSending(p);
              },
              delivered: () => {
                delivered = true;
              },
              undo: () => {},
            },
          }
        : {}),
      ...fence.hooks,
      onIdentity: (row) => {
        agent = row;
        rec = j.patch({
          agentKey: `${ws}/${row.name}`,
          agentId: row.incarnation,
          paneId: row.paneId,
          paneIdentity: row.paneIdentity ?? null,
        });
      },
    });
  } catch (err) {
    // job.start carried the prompt: delivered, whatever the spawn's rollback did after.
    if (delivered) {
      j.finish("done", ident(), "sent");
      throw err;
    }
    if (err instanceof FirstPromptUnknownError) {
      return {
        actionReceipt: publicReceipt(j.finish("unknown", ident(), "unknown")),
        replayed: false,
        ...(agent ? { agent } : {}),
      };
    }
    // spawnAgent rolled its own resources back; a row it had to keep is not proven gone.
    if (savedAgent(db, rec) !== undefined) {
      j.patch({ errorCode: errName(err) });
      j.pending(`the spawn failed (${errName(err)}) and its pane was kept`, "spawned");
    }
    // A pane was asked for and not proven gone: never `failed`, whose retry would make another.
    if (!fence.proven()) {
      if (rec.agentId !== null) {
        // Its identity is journaled: a retry re-runs the fenced cleanup, resetting once it is gone.
        j.patch({ errorCode: errName(err) });
        j.pending(
          `the spawn failed (${errName(err)}) and its pane ${rec.paneId ?? "?"} is not proven gone`,
          "spawned",
        );
      }
      // No identity to clean up by: frozen.
      j.finish("unknown", null, "unknown", errName(err));
      throw err;
    }
    j.failed(err);
    throw err;
  }
  agent = spawned;
  const me = ident() ?? { key: `${ws}/${spawned.name}`, id: spawned.incarnation };
  if (prompt === undefined) {
    return {
      actionReceipt: publicReceipt(j.finish("done", me, "not-requested")),
      replayed: false,
      agent: spawned,
    };
  }
  if (spawned.firstSend !== undefined || delivered) {
    return {
      actionReceipt: publicReceipt(j.finish("done", me, "sent")),
      replayed: false,
      agent: spawned,
      ...(spawned.firstSend !== undefined ? { send: spawned.firstSend } : {}),
    };
  }
  // The pane cannot take (or confirm) a prompt: nothing was sent; roll back so the id can retry.
  if (spawned.ctl === "missing" || spawned.ctl === "refused") {
    return unsentAfterSpawn(
      db,
      j,
      spawned,
      new AgentCtlUnreachableError(
        spawned.name,
        ws,
        spawned.ctlSocket,
        spawned.ctl,
        remoteLoopHost(spawned),
        spawned.ctlPane,
      ),
    );
  }
  if (spawned.trustDialog === true) {
    return unsentAfterSpawn(db, j, spawned, new SpawnTrustDialogError(spawned.name));
  }
  journalSending(spawned);
  let undelivered = false;
  let sent: SendResult;
  try {
    sent = await sendToAgent(db, spawned.name, prompt, {
      workstream: ws,
      expect: { incarnation: spawned.incarnation, paneId: spawned.paneId },
      msgId,
      ...(spawned.ctlIncarnation !== undefined
        ? { expectIncarnation: spawned.ctlIncarnation }
        : {}),
      onUndelivered: () => {
        undelivered = true;
      },
    });
  } catch (err) {
    if (sending && definitelyUnsent(err)) return unsentAfterSpawn(db, j, spawned, err);
    // It may have landed: keep the pane, never resend.
    return {
      actionReceipt: publicReceipt(j.finish("unknown", me, "unknown")),
      replayed: false,
      agent: spawned,
    };
  }
  if (undelivered) {
    return {
      actionReceipt: publicReceipt(j.finish("unknown", me, "unknown")),
      replayed: false,
      agent: spawned,
      send: sent,
    };
  }
  return {
    actionReceipt: publicReceipt(j.finish("done", me, "sent")),
    replayed: false,
    agent: spawned,
    send: sent,
  };
}

/** Proved unsent after the pane exists: roll back this attempt's own resources, then `failed` (or pending if the pane survives). */
async function unsentAfterSpawn(
  db: Db,
  j: Journal,
  agent: SpawnedAgent,
  err: unknown,
): Promise<never> {
  const ws = agent.workstreamName;
  const row = getAgentForCleanup(db, agent.name, ws);
  const staged =
    row !== undefined && row.incarnation === agent.incarnation ? stagedOf(db, row) : undefined;
  let gone = false;
  try {
    const rolled = await rollbackSpawn(
      db,
      agent.name,
      agent.paneId,
      staged,
      agent.incarnation,
      ws,
      undefined,
      undefined,
      agent.paneIdentity,
      false,
      j.context,
    );
    gone = rolled.gone && getAgentForCleanup(db, agent.name, ws)?.incarnation !== agent.incarnation;
  } catch {
    // not proven: pending below
  }
  if (!gone) {
    j.patch({ errorCode: errName(err) });
    j.pending(
      `nothing was sent (${errName(err)}) but pane ${agent.paneId} is not proven gone; once it is: mu agent close ${agent.name} -w ${ws}`,
      "spawned",
    );
  }
  j.failed(err);
  throw err;
}

// ─── task-bound ─────────────────────────────────────────────────────

async function taskBound(
  db: Db,
  req: TaggedSpawnRequest,
  task: string,
  j: Journal,
  saved: ActionReceiptRow | undefined,
): Promise<TaggedSpawnOutcome> {
  const ws = req.spawn.workstream;
  const key = actionAttemptKey(j.id);
  const taskId = taskIdFor(db, task, ws);
  const inner = (): SpawnReceipt | undefined =>
    taskId === null ? undefined : getReceipt(db, taskId, key);
  // A crash between the attempt's delivery and this receipt: finish from the attempt's journal.
  const before = inner();
  if (saved !== undefined && before?.state === "sent") return mirror(j, before, true);
  if (
    saved !== undefined &&
    saved.evidence?.taskId !== undefined &&
    saved.evidence.taskId !== taskId
  ) {
    throw new ActionConflictError(
      j.id,
      `task ${ws}/${task} is not the task this action started on`,
    );
  }
  const base = {
    task,
    spawn: { ...req.spawn, actionContext: j.context },
    onReceipt: (rec: SpawnReceipt) => syncPhase(j, rec),
    // The durable creation boundary: committed before the mux is asked for the pane.
    onPaneCreate: () => {
      j.patch({ state: "pending", phase: "spawned" });
    },
  };
  // It may have written: reconciled on its saved msgId first, never respawned or resent, and
  // before the implicit brief is read (only a new send's; a reader that fails now only leaves
  // a confirmed attempt's brief note pending).
  if (saved !== undefined && (before?.state === "sending" || before?.state === "unknown")) {
    let known: { text: string; generated: boolean } | undefined;
    try {
      known = req.text !== undefined ? { text: req.text, generated: false } : req.brief?.();
    } catch {
      known = undefined;
    }
    const reconcileReq =
      known === undefined
        ? { ...base, text: "", pinBrief: false as const }
        : { ...base, text: known.text, ...(known.generated ? { generated: true } : {}) };
    const out = await attempt(j, inner, () => reconcileTaskAction(db, reconcileReq));
    if (out !== undefined) return finishTask(j, saved, out);
  }
  // Frozen with no attempt to reconcile (its pane may exist): answered as saved.
  if (saved?.state === "unknown") return { actionReceipt: publicReceipt(saved), replayed: true };
  // Its creation boundary was journaled and no identity was ever reported (a crash between the
  // mux's pane and its identity): a pane may exist, so never a second spawn.
  if (
    saved?.state === "pending" &&
    saved.phase === "spawned" &&
    (before === undefined || before.state === "reserved")
  ) {
    j.pending(
      "its creation request has no reported identity (a pane may exist): check the workstream's panes and close any leftover, then retry",
      "spawned",
    );
  }
  let text = req.text;
  let generated = false;
  if (text === undefined && req.brief !== undefined) {
    const b = req.brief();
    text = b.text;
    generated = b.generated;
  }
  if (text === undefined) throw new Error("a tagged task spawn needs its text or a brief");
  const attemptReq = { ...base, text, ...(generated ? { generated } : {}) };
  const briefSha = req.text === undefined ? sha256(text) : undefined;
  if (saved === undefined) {
    j.insert(null, {
      task: `${ws}/${task}`,
      taskId,
      ...(briefSha !== undefined ? { briefSha } : {}),
    });
  } else if (briefSha !== undefined && saved.evidence?.briefSha !== briefSha) {
    throw new ActionConflictError(
      j.id,
      "the task's brief changed since this action first resolved it",
      publicReceipt(saved),
    );
  }
  const out = await attempt(j, inner, () => spawnForTaskAction(db, attemptReq));
  return finishTask(j, saved, out);
}

/** Run the attempt; a throw leaves the action receipt where the attempt's journal says. */
async function attempt<T>(
  j: Journal,
  inner: () => SpawnReceipt | undefined,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const now = inner();
    // Refused before any effect, or proved unsent and rolled back by the attempt.
    if (now === undefined || now.state === "failed") {
      j.failed(err);
      throw err;
    }
    syncPhase(j, now);
    // It may have landed, or its pane may exist with no identity: frozen.
    if (now.state === "unknown" || attemptNotProvenGone(now)) {
      const ident =
        now.agentId === null ? null : { key: `${now.workstream}/${now.name}`, id: now.agentId };
      j.finish("unknown", ident, "unknown", errName(err));
      throw err;
    }
    j.patch({ errorCode: errName(err) });
    throw err;
  }
}

function finishTask(
  j: Journal,
  saved: ActionReceiptRow | undefined,
  out: TaskSpawnOutcome,
): TaggedSpawnOutcome {
  const done = mirror(j, out.receipt, saved !== undefined && out.replay);
  return {
    ...done,
    ...(out.agent !== undefined ? { agent: out.agent } : {}),
    ...(out.send !== undefined ? { send: out.send } : {}),
    task: out,
  };
}

/** The attempt's identity and phase onto the action receipt (still pending). */
function syncPhase(j: Journal, rec: SpawnReceipt): void {
  j.patch({
    state: "pending",
    phase:
      rec.state === "reserved"
        ? "reserved"
        : rec.state === "pane" || rec.state === "claimed"
          ? "spawned"
          : "sending",
    agentKey: `${rec.workstream}/${rec.name}`,
    agentId: rec.agentId,
    paneId: rec.paneId,
    msgId: rec.msgId,
    transport: rec.transport,
  });
}

/** A `sent` or `unknown` attempt finishes the action receipt the same way. */
function mirror(j: Journal, rec: SpawnReceipt, replayed: boolean): TaggedSpawnOutcome {
  syncPhase(j, rec);
  const ident =
    rec.agentId === null ? null : { key: `${rec.workstream}/${rec.name}`, id: rec.agentId };
  const row =
    rec.state === "sent" ? j.finish("done", ident, "sent") : j.finish("unknown", ident, "unknown");
  return { actionReceipt: publicReceipt(row), replayed };
}

// ─── the public SDK, tagged ─────────────────────────────────────────

/** A tagged `spawnAgent`'s answer: the action's receipt, and this run's agent and send. */
export type TaggedSpawnResult = Omit<TaggedSpawnOutcome, "task">;

/** The hooks a tagged SDK spawn's journal owns; a prompt is `firstPrompt` (taskless) or `text`. */
function refuseJournalHooks(opts: Partial<Pick<SpawnAgentOptions, JournalHooks>>): void {
  const given = (["onIdentity", "firstTurn", "onPaneCreate", "onRollback"] as const).filter(
    (k) => opts[k] !== undefined,
  );
  if (given.length > 0) {
    throw new TypeError(`a tagged spawn journals itself: ${given.join(", ")} are its own`);
  }
}

/**
 * `spawnAgent` with an `actionContext`: the taskless tagged spawn, `firstPrompt` its text. A
 * replay answers from the action receipt alone (no live agent needed): `{ actionReceipt,
 * replayed: true }`.
 */
export async function spawnAgentTagged(
  db: Db,
  opts: SpawnAgentOptions & { actionContext: ActionContext },
): Promise<TaggedSpawnResult> {
  const { actionContext, onIdentity, firstPrompt, firstTurn, onPaneCreate, onRollback, ...spawn } =
    opts;
  refuseJournalHooks({ onIdentity, firstTurn, onPaneCreate, onRollback });
  const { task: _task, ...out } = await spawnTagged(db, {
    spawn: { ...spawn, actionContext },
    ...(firstPrompt !== undefined ? { text: firstPrompt } : {}),
  });
  return out;
}

/**
 * `spawnForTask` with an `actionContext`: the task-bound tagged spawn (`attempt` is the
 * action's own, never given). A replay answers from the action receipt alone (no live task,
 * agent or attempt row; no brief pinned): `{ actionReceipt, replayed: true }`.
 */
export async function spawnForTaskTagged(
  db: Db,
  req: TaskSpawnRequest & { spawn: { actionContext: ActionContext } },
): Promise<TaggedSpawnOutcome> {
  if (req.attempt !== undefined) {
    throw new TypeError("a tagged task spawn's attempt is its action id: drop `attempt`");
  }
  const { firstPrompt, firstTurn, onPaneCreate, onRollback, ...spawn } = req.spawn;
  refuseJournalHooks({ firstTurn, onPaneCreate, onRollback });
  if (firstPrompt !== undefined) {
    throw new TypeError("a task spawn's prompt is its `text`: drop `spawn.firstPrompt`");
  }
  const text = req.text;
  return spawnTagged(db, {
    task: req.task,
    spawn,
    // A generated brief is the implicit one: hashed as omitted, its digest checked.
    ...(req.generated === true ? { brief: () => ({ text, generated: true }) } : { text }),
  });
}
