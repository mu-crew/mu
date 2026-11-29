// mu — **action receipts**: the machine-local journal of tagged actions
// (`--action-id`), docs/VOCABULARY.md § action receipt. Slice 4 spec §1.
//
// One `action_receipts` row per action id, on its originating DB (no TTL, no
// failover, lost by a rebuild). The request is hashed (SHA-256 of canonical
// `{verb, target, context, request}`): the same id with another hash is a
// conflict (exit 4), even after a failure.
//
//   register / note   `journalSync`: receipt check, mutation, captured ops and
//                     the `done` receipt in ONE immediate transaction. The
//                     receipt is checked before any live target is needed, so
//                     a replay answers after the task or call is gone.
//   agent spawn       src/agents/action-spawn.ts, under `withActionLock` (a
//                     strict file lock, dead holders reclaimed at once): the
//                     `pending` sub-phases reserved < spawned < sending, then
//                     done | failed (proved unsent and rolled back) | unknown.
//
// Context is declared attribution (src/action-context.ts), never auth. It is
// stamped onto ops through `op_ctx` by synchronous scopes only.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  type ActionContext,
  type ActionOrigin,
  type ActionPrincipal,
  actionContextJson,
  canonicalJson,
  parseActionContext,
  type TaskKey,
} from "./action-context.js";
import type { Db } from "./db.js";
import type { ActionReceiptState, ActionVerb, SpawnPhase } from "./db-decisions.js";
import { locksDir, withFileLock } from "./file-lock.js";
import { withOpContext } from "./op-context.js";
import { qualifiedRefProblem } from "./workstream-scope.js";

export type { ActionReceiptState, ActionVerb, SpawnPhase } from "./db-decisions.js";

/** An `<op hlc>`: the serialized HLC, originating machine included. */
export type OpHlc = string;

/** What a finished action produced; enough to answer a replay without any live row. */
export type ActionResultRef =
  | { kind: "delegate"; callId: string; task: TaskKey }
  | { kind: "note"; task: TaskKey; noteOp: OpHlc }
  | {
      kind: "spawn";
      agent: TaskKey;
      agentId: number;
      delivery: "not-requested" | "sent" | "unsent" | "unknown";
    };

export interface ActionReceipt {
  context: ActionContext;
  verb: ActionVerb;
  target: string;
  state: ActionReceiptState;
  phase: SpawnPhase | null;
  result: ActionResultRef | null;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The journal row with the recovery columns a spawn reads (never the prompt). */
export interface ActionReceiptRow extends ActionReceipt {
  actionId: string;
  requestSha: string;
  agentKey: string | null;
  agentId: number | null;
  paneId: string | null;
  paneIdentity: string | null;
  msgId: string | null;
  transport: string | null;
  evidence: Record<string, unknown> | null;
}

interface RawReceipt {
  action_id: string;
  verb: ActionVerb;
  target_key: string;
  request_sha: string;
  action_context: string;
  state: ActionReceiptState;
  result_json: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  spawn_phase: SpawnPhase | null;
  agent_key: string | null;
  agent_id: number | null;
  pane_id: string | null;
  pane_identity: string | null;
  msg_id: string | null;
  transport: string | null;
  spawn_evidence_json: string | null;
}

const parseJson = <T>(text: string | null): T | null => {
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

function fromRaw(r: RawReceipt): ActionReceiptRow {
  return {
    actionId: r.action_id,
    context: parseActionContext(r.action_context) as ActionContext,
    verb: r.verb,
    target: r.target_key,
    state: r.state,
    phase: r.spawn_phase,
    result: parseJson<ActionResultRef>(r.result_json),
    errorCode: r.error_code,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    requestSha: r.request_sha,
    agentKey: r.agent_key,
    agentId: r.agent_id,
    paneId: r.pane_id,
    paneIdentity: r.pane_identity,
    msgId: r.msg_id,
    transport: r.transport,
    evidence: parseJson<Record<string, unknown>>(r.spawn_evidence_json),
  };
}

/** The public face of a row: the spec's `ActionReceipt`, no recovery columns. */
export function publicReceipt(r: ActionReceiptRow): ActionReceipt {
  return {
    context: r.context,
    verb: r.verb,
    target: r.target,
    state: r.state,
    phase: r.phase,
    result: r.result,
    errorCode: r.errorCode,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** The journal row of `actionId` (any case), with its recovery columns. */
export function readActionReceiptRow(db: Db, actionId: string): ActionReceiptRow | undefined {
  const r = db
    .prepare("SELECT * FROM action_receipts WHERE action_id = ?")
    .get(actionId.toLowerCase()) as RawReceipt | undefined;
  return r === undefined ? undefined : fromRaw(r);
}

/** The receipt of `actionId` on this DB, or undefined. */
export function readActionReceipt(db: Db, actionId: string): ActionReceipt | undefined {
  const row = readActionReceiptRow(db, actionId);
  return row === undefined ? undefined : publicReceipt(row);
}

// ─── errors ─────────────────────────────────────────────────────────

/** Bad action flags or context (CLI: usage, exit 2). Nothing is written. */
export class ActionContextInvalidError extends Error {
  override readonly name = "ActionContextInvalidError";
}

/** The id is taken by another request (different hash), or would take credit for another's result. Exit 4. */
export class ActionConflictError extends Error {
  override readonly name = "ActionConflictError";
  constructor(
    public readonly actionId: string,
    public readonly why: string,
    public readonly receipt?: ActionReceipt,
  ) {
    super(`action ${actionId}: ${why}; nothing was done`);
  }
}

/** Another live caller holds the action's lock: nothing was done. Exit 4. */
export class ActionBusyError extends Error {
  override readonly name = "ActionBusyError";
  constructor(
    public readonly actionId: string,
    public readonly receipt?: ActionReceipt,
  ) {
    super(`action ${actionId} is being run by another caller; retry the same id later`);
  }
}

/** The action's outcome cannot be established or safely undone yet: nothing new was done. Exit 4. */
export class ActionPendingError extends Error {
  override readonly name = "ActionPendingError";
  constructor(
    public readonly actionId: string,
    public readonly detail: string,
    public readonly receipt: ActionReceipt,
  ) {
    super(`action ${actionId} is pending: ${detail}`);
  }
}

// ─── flags and context ──────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;

/** An opaque identity part: 1..128 bytes, no whitespace or control characters. */
function opaque(raw: string, what: string): string {
  const bytes = Buffer.byteLength(raw);
  if (bytes === 0 || bytes > 128 || /[\s\p{Cc}]/u.test(raw)) {
    throw new ActionContextInvalidError(
      `${what} must be 1-128 bytes with no whitespace or control characters`,
    );
  }
  return raw;
}

/** `<ws>/<name>` by mu's name rules. */
function taskKey(raw: string, what: string): TaskKey {
  const slash = raw.indexOf("/");
  const problem = slash < 0 ? `${what} needs <workstream>/<name>` : qualifiedRefProblem(raw);
  if (problem !== undefined) throw new ActionContextInvalidError(`${what}: ${problem}`);
  if (!NAME_RE.test(raw.slice(slash + 1))) {
    throw new ActionContextInvalidError(`${what}: ${JSON.stringify(raw)} is not a valid name`);
  }
  return raw as TaskKey;
}

function principal(raw: string): ActionPrincipal {
  const colon = raw.indexOf(":");
  const kind = raw.slice(0, colon);
  const rest = raw.slice(colon + 1);
  if (kind === "mural" || kind === "user") {
    return `${kind}:${opaque(rest, `--initiator ${kind}:<id>`)}` as ActionPrincipal;
  }
  if (kind === "agent") return `agent:${taskKey(rest, "--initiator agent:<ws>/<name>")}`;
  throw new ActionContextInvalidError(
    "--initiator takes mural:<id>, user:<id> or agent:<workstream>/<name>",
  );
}

function origin(raw: string): ActionOrigin {
  if (raw.startsWith("task:"))
    return { kind: "task", task: taskKey(raw.slice(5), "--action-origin task:") };
  const m = /^thread:pi:([^@]+)@(.+)$/.exec(raw);
  if (m?.[1] !== undefined && m[2] !== undefined && UUID_RE.test(m[1])) {
    return {
      kind: "thread",
      sessionKey: `pi:${m[1].toLowerCase()}`,
      entryId: opaque(m[2], "--action-origin's entry id"),
    };
  }
  throw new ActionContextInvalidError(
    "--action-origin takes thread:pi:<uuid>@<entryId> (a turn, not a bare session) or task:<workstream>/<id>",
  );
}

export interface ActionFlags {
  actionId?: string | undefined;
  initiator?: string | undefined;
  onBehalfOf?: string | undefined;
  actionOrigin?: string | undefined;
}

/**
 * The CLI's action flags as a context; undefined when none is given (the verb
 * behaves exactly as before). `--action-id` and `--initiator` go together; the
 * optional two need them. Throws {@link ActionContextInvalidError}.
 */
export function actionContextFromFlags(f: ActionFlags): ActionContext | undefined {
  const any = [f.actionId, f.initiator, f.onBehalfOf, f.actionOrigin].some((v) => v !== undefined);
  if (!any) return undefined;
  if (f.actionId === undefined || f.initiator === undefined) {
    throw new ActionContextInvalidError(
      "--action-id and --initiator are required together (and by --on-behalf-of / --action-origin)",
    );
  }
  if (!UUID_RE.test(f.actionId)) throw new ActionContextInvalidError("--action-id must be a UUID");
  let onBehalfOf: `user:${string}` | null = null;
  if (f.onBehalfOf !== undefined) {
    if (!f.onBehalfOf.startsWith("user:"))
      throw new ActionContextInvalidError("--on-behalf-of takes user:<id>");
    onBehalfOf = `user:${opaque(f.onBehalfOf.slice(5), "--on-behalf-of user:<id>")}`;
  }
  return {
    actionId: f.actionId.toLowerCase(),
    initiator: principal(f.initiator),
    onBehalfOf,
    origin: f.actionOrigin === undefined ? null : origin(f.actionOrigin),
  };
}

/** A context handed to the SDK: the same checks as the flags, canonical case. */
export function normalizeActionContext(ctx: ActionContext): ActionContext {
  const origin = ctx.origin;
  const out = actionContextFromFlags({
    actionId: ctx.actionId,
    initiator: ctx.initiator,
    ...(ctx.onBehalfOf !== null ? { onBehalfOf: ctx.onBehalfOf } : {}),
    ...(origin === null
      ? {}
      : {
          actionOrigin:
            origin.kind === "task"
              ? `task:${origin.task}`
              : `thread:${origin.sessionKey}@${origin.entryId}`,
        }),
  });
  if (out === undefined) throw new ActionContextInvalidError("empty action context");
  return out;
}

// ─── request identity ───────────────────────────────────────────────

/** Marks an option the caller left out, so leaving it out and passing a value never hash alike. */
export const OMITTED = { omitted: true } as const;

/** Lowercase SHA-256 of canonical `{verb, target, context, request}`. */
export function actionRequestSha(
  verb: ActionVerb,
  target: string,
  context: ActionContext,
  request: unknown,
): string {
  return createHash("sha256")
    .update(canonicalJson({ verb, target, context, request }))
    .digest("hex");
}

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

// ─── writes ─────────────────────────────────────────────────────────

const nowIso = (): string => new Date().toISOString();

/** Insert a new receipt (the caller checked there is none). */
export function insertActionReceipt(
  db: Db,
  r: {
    context: ActionContext;
    verb: ActionVerb;
    target: string;
    requestSha: string;
    state: ActionReceiptState;
    phase?: SpawnPhase | null;
    result?: ActionResultRef | null;
    msgId?: string | null;
    evidence?: Record<string, unknown> | null;
  },
): ActionReceiptRow {
  const at = nowIso();
  db.prepare(
    `INSERT INTO action_receipts
       (action_id, verb, target_key, request_sha, action_context, state, result_json,
        created_at, updated_at, spawn_phase, msg_id, spawn_evidence_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    r.context.actionId,
    r.verb,
    r.target,
    r.requestSha,
    actionContextJson(r.context),
    r.state,
    r.result == null ? null : canonicalJson(r.result),
    at,
    at,
    r.phase ?? null,
    r.msgId ?? null,
    r.evidence == null ? null : canonicalJson(r.evidence),
  );
  const row = readActionReceiptRow(db, r.context.actionId);
  if (row === undefined) throw new Error("action receipt vanished after insert");
  return row;
}

/** What an update may set. `undefined` leaves a column; `null` clears it. */
export interface ActionReceiptPatch {
  state?: ActionReceiptState;
  phase?: SpawnPhase | null;
  result?: ActionResultRef | null;
  errorCode?: string | null;
  agentKey?: string | null;
  agentId?: number | null;
  paneId?: string | null;
  paneIdentity?: string | null;
  msgId?: string | null;
  transport?: string | null;
  evidence?: Record<string, unknown> | null;
}

const PATCH_COLUMN: Record<keyof ActionReceiptPatch, string> = {
  state: "state",
  phase: "spawn_phase",
  result: "result_json",
  errorCode: "error_code",
  agentKey: "agent_key",
  agentId: "agent_id",
  paneId: "pane_id",
  paneIdentity: "pane_identity",
  msgId: "msg_id",
  transport: "transport",
  evidence: "spawn_evidence_json",
};

/** Patch a receipt (journal writes are autocommits: each lands before the effect it precedes). */
export function updateActionReceipt(
  db: Db,
  actionId: string,
  patch: ActionReceiptPatch,
): ActionReceiptRow {
  const keys = (Object.keys(patch) as (keyof ActionReceiptPatch)[]).filter(
    (k) => patch[k] !== undefined,
  );
  const value = (k: keyof ActionReceiptPatch): string | number | null => {
    const v = patch[k];
    if (v === null || v === undefined) return null;
    if (k === "result" || k === "evidence") return canonicalJson(v);
    return v as string | number;
  };
  db.prepare(
    `UPDATE action_receipts SET ${[...keys.map((k) => `${PATCH_COLUMN[k]} = ?`), "updated_at = ?"].join(", ")}
      WHERE action_id = ?`,
  ).run(...keys.map(value), nowIso(), actionId);
  const row = readActionReceiptRow(db, actionId);
  if (row === undefined) throw new Error("action receipt vanished");
  return row;
}

/** A tagged call's answer: its receipt and whether a saved one answered (nothing new was done). */
export interface JournaledOutcome<T> {
  actionReceipt: ActionReceipt;
  replayed: boolean;
  /** The mutation's own result; only on the run that did it. */
  value?: T;
}

/**
 * A synchronous tagged action (register, note): the receipt check, `run` (the
 * mutation, its captured ops stamped with the context) and the `done` receipt
 * in ONE immediate transaction. A saved receipt with the same hash answers
 * without calling `run` (no live target needed); another hash is a conflict.
 * A throw rolls back the mutation and writes no receipt.
 */
export function journalSync<T>(
  db: Db,
  a: { context: ActionContext; verb: ActionVerb; target: string; request: unknown },
  run: () => { value: T; result: ActionResultRef },
): JournaledOutcome<T> {
  const context = normalizeActionContext(a.context);
  const sha = actionRequestSha(a.verb, a.target, context, a.request);
  return withOpContext(db, { actionContext: context }, () =>
    db
      .transaction((): JournaledOutcome<T> => {
        const saved = readActionReceiptRow(db, context.actionId);
        if (saved !== undefined) {
          if (saved.requestSha !== sha) {
            throw new ActionConflictError(
              context.actionId,
              "this id was used for another request",
              publicReceipt(saved),
            );
          }
          // A synchronous action leaves only `done` (its failure writes no row).
          return { actionReceipt: publicReceipt(saved), replayed: true };
        }
        const { value, result } = run();
        const row = insertActionReceipt(db, {
          context,
          verb: a.verb,
          target: a.target,
          requestSha: sha,
          state: "done",
          result,
        });
        return { actionReceipt: publicReceipt(row), replayed: false, value };
      })
      .immediate(),
  );
}

/** The HLC of the newest note put: inside the writer's transaction, the one it just made. */
export function lastNotePutHlc(db: Db): OpHlc {
  const r = db
    .prepare("SELECT hlc FROM ops WHERE entity = 'note' AND op = 'put' ORDER BY seq DESC LIMIT 1")
    .get() as { hlc: string } | undefined;
  if (r === undefined) throw new Error("the note's op was not captured");
  return r.hlc;
}

/**
 * Run `fn` with `ctx` as the op context's action (a synchronous scope; never
 * across an await). No context: `fn` runs as it would have.
 */
export function withActionContext<T>(
  db: Db,
  ctx: ActionContext | null | undefined,
  fn: () => T,
): T {
  return ctx == null ? fn() : withOpContext(db, { actionContext: ctx }, fn);
}

// ─── the action lock ────────────────────────────────────────────────

/**
 * The DB file as one canonical path (symlinks resolved), so two spellings share one lock:
 * the file's real path, or (not created yet) its directory's real path and its name.
 */
function canonicalDbPath(db: Db): string {
  if (db.memory || db.name === "") return ":memory:";
  try {
    return realpathSync(db.name);
  } catch {
    try {
      return join(realpathSync(dirname(db.name)), basename(db.name));
    } catch {
      return db.name;
    }
  }
}

/** `<canonical db dir>/locks/action-<16 hex>.lock`, keyed by the canonical DB and the action id. */
export function actionLockPath(db: Db, actionId: string): string {
  const canonical = canonicalDbPath(db);
  const base = canonical === ":memory:" ? locksDir() : join(dirname(canonical), "locks");
  const key = sha256(`${canonical}\n${actionId.toLowerCase()}`).slice(0, 16);
  return join(base, `action-${key}.lock`);
}

/**
 * Run `fn` holding the action's lock: strict (fails closed, released by token)
 * and `staleLockMs: 0`, so a holder whose process is gone is reclaimed at once
 * while a live one is never evicted by age. Unavailable: {@link ActionBusyError}.
 */
export async function withActionLock<T>(
  db: Db,
  actionId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withFileLock(actionLockPath(db, actionId), `action ${actionId}`, fn, {
    strict: true,
    staleLockMs: 0,
    timeoutEnvVar: "MU_AGENT_LOCK_TIMEOUT_MS",
    onUnavailable: () => {
      const saved = readActionReceipt(db, actionId);
      throw new ActionBusyError(actionId, saved);
    },
  });
}
