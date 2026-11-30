// Machine-local turn facts absent from OSC 7501, keyed by pane and mux server.
// A legacy null identity can match a row without proving server ownership.
import type { Db } from "./db.js";

/** Sentinel identity used on a remote host for hook_turns rows keyed by MU_REMOTE_KEY. */
export const REMOTE_TURN_IDENTITY = "remote";

export interface PaneKey {
  paneId: string;
  identity: string | null;
}

export interface TurnRecord {
  sessionId: string;
  turns: number;
  lastText: string | null;
  lastTextTurn: number | null;
  updatedAt: number;
  generationId: string | null;
  pendingText: string | null;
}

interface StoredRecord extends TurnRecord {
  rowId: number | null;
  generationSettled: 0 | 1;
  identity: string | null;
  pendingGenerationId: string | null;
}

function read(db: Db, key: PaneKey): StoredRecord | undefined {
  const clause = key.identity === null ? "identity IS NULL" : "identity = ?";
  const args = key.identity === null ? [key.paneId] : [key.paneId, key.identity];
  return db
    .prepare(`SELECT rowid AS rowId, identity, generation_settled AS generationSettled, session_id AS sessionId, turns,
    last_text AS lastText, last_text_turn AS lastTextTurn, updated_at AS updatedAt,
    generation_id AS generationId, pending_generation_id AS pendingGenerationId,
    pending_text AS pendingText FROM hook_turns
    WHERE pane_id = ? AND ${clause}
    ORDER BY updated_at DESC, rowid DESC LIMIT 1`)
    .get(...args) as StoredRecord | undefined;
}

/** Compare sessionId as well as turns: a new session starts at zero until
 * its first allowed Stop sets turns to 1. lastTextTurn === turns means the
 * latest settled turn supplied lastText. */
export function readTurnRecord(db: Db, key: PaneKey): TurnRecord | undefined {
  const row = read(db, key);
  if (row === undefined) return undefined;
  const {
    rowId: _id,
    identity: _identity,
    generationSettled: _settled,
    pendingGenerationId: _pending,
    ...record
  } = row;
  return record;
}

function payloadOf(payload: unknown): Record<string, unknown> {
  return typeof payload === "object" && payload !== null
    ? (payload as Record<string, unknown>)
    : {};
}
function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

type PendingEntry = [sessionId: string, generationId: string, text: string];
const MAX_PENDING = 8;

function parsePending(
  raw: string | null,
  fallbackSession: string,
  fallbackText: string | null,
): PendingEntry[] {
  if (raw === null) return [];
  if (raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (e): e is PendingEntry =>
            Array.isArray(e) &&
            e.length === 3 &&
            typeof e[0] === "string" &&
            typeof e[1] === "string" &&
            typeof e[2] === "string",
        );
      }
    } catch {
      /* fall through */
    }
  }
  return fallbackText !== null ? [[fallbackSession, raw, fallbackText]] : [];
}

function serializePending(entries: PendingEntry[]): { raw: string | null; latest: string | null } {
  if (entries.length === 0) return { raw: null, latest: null };
  const bounded = entries.slice(-MAX_PENDING);
  return { raw: JSON.stringify(bounded), latest: bounded[bounded.length - 1]?.[2] ?? null };
}

export interface RecordedTurn {
  sessionId: string;
  turns: number;
}

function update(
  db: Db,
  key: PaneKey,
  payload: unknown,
  stop: boolean,
  settled: boolean,
): RecordedTurn | undefined {
  const p = payloadOf(payload);
  const sessionId = text(p.session_id);
  if (sessionId === null) return undefined;
  const generation = text(p.generation_id);
  // Validate recordText payloads before touching row state so a malformed or
  // generation-less response cannot reset the active session.
  if (!stop && (generation === null || typeof p.text !== "string")) return undefined;
  return db
    .transaction((): RecordedTurn | undefined => {
      const old = read(db, key);
      const pendingList = parsePending(
        old?.pendingGenerationId ?? null,
        old?.sessionId ?? sessionId,
        old?.pendingText ?? null,
      );
      // recordText never switches or resets an existing row's active session; it attaches
      // directly if matching the active session's last Stop generation, else stages into the
      // bounded (session_id, generation_id) map so concurrent/delayed sessions never clobber.
      if (!stop && old !== undefined && old.sessionId !== sessionId) {
        if (generation !== null && typeof p.text === "string") {
          const next = pendingList.filter(([s, g]) => !(s === sessionId && g === generation));
          next.push([sessionId, generation, p.text]);
          const { raw, latest } = serializePending(next);
          db.prepare(
            `UPDATE hook_turns SET pending_generation_id = ?, pending_text = ?, updated_at = ?
             WHERE rowid = ?`,
          ).run(raw, latest, Date.now(), old.rowId);
        }
        return undefined;
      }
      const row: StoredRecord =
        old?.sessionId === sessionId
          ? old
          : {
              rowId: old?.rowId ?? null,
              identity: key.identity,
              generationSettled: 0,
              sessionId,
              turns: 0,
              lastText: null,
              lastTextTurn: null,
              updatedAt: 0,
              generationId: null,
              pendingGenerationId: null,
              pendingText: null,
            };
      row.identity = key.identity;
      if (stop) {
        if (settled) row.turns += 1;
        row.generationId = generation;
        row.generationSettled = settled ? 1 : 0;
        const direct =
          typeof p.last_assistant_message === "string" ? p.last_assistant_message : null;
        let pending: string | null = null;
        let remaining = pendingList;
        if (generation !== null) {
          const idx = pendingList.findIndex(([s, g]) => s === sessionId && g === generation);
          if (idx >= 0) {
            pending = pendingList[idx]?.[2] ?? null;
            remaining = [...pendingList.slice(0, idx), ...pendingList.slice(idx + 1)];
          }
        }
        // Keep remaining pending entries across sessions (bounded by MAX_PENDING) so an
        // intervening Stop for session A never discards a staged answer for session B.
        const { raw, latest } = serializePending(remaining);
        row.pendingGenerationId = raw;
        row.pendingText = latest;
        if (direct !== null || pending !== null) {
          row.lastText = direct ?? pending;
          row.lastTextTurn = settled ? row.turns : null;
        }
      } else if (generation !== null && typeof p.text === "string") {
        if (generation === row.generationId) {
          row.lastText = p.text;
          row.lastTextTurn = row.generationSettled ? row.turns : null;
        } else {
          const next = pendingList.filter(([s, g]) => !(s === sessionId && g === generation));
          next.push([sessionId, generation, p.text]);
          const { raw, latest } = serializePending(next);
          row.pendingGenerationId = raw;
          row.pendingText = latest;
        }
      }
      row.updatedAt = Date.now();
      const res = db
        .prepare(`INSERT INTO hook_turns (rowid, pane_id, identity, session_id, turns, last_text,
      last_text_turn, generation_id, generation_settled, pending_generation_id, pending_text, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rowid) DO UPDATE SET identity=excluded.identity, session_id=excluded.session_id,
      turns=excluded.turns, last_text=excluded.last_text, last_text_turn=excluded.last_text_turn,
      generation_id=excluded.generation_id, generation_settled=excluded.generation_settled,
      pending_generation_id=excluded.pending_generation_id,
      pending_text=excluded.pending_text, updated_at=excluded.updated_at`)
        .run(
          row.rowId,
          key.paneId,
          row.identity,
          sessionId,
          row.turns,
          row.lastText,
          row.lastTextTurn,
          row.generationId,
          row.generationSettled,
          row.pendingGenerationId,
          row.pendingText,
          row.updatedAt,
        );
      return res.changes > 0 ? { sessionId, turns: row.turns } : undefined;
    })
    .immediate();
}

/** A blocked Stop updates text but continues the current turn. Never fails a hook. */
export function recordStop(
  db: Db,
  key: PaneKey,
  payload: unknown,
  opts: { settled?: boolean } = {},
): RecordedTurn | undefined {
  try {
    return update(db, key, payload, true, opts.settled !== false);
  } catch {
    /* best effort */
    return undefined;
  }
}

export function recordText(db: Db, key: PaneKey, payload: unknown): void {
  try {
    update(db, key, payload, false, false);
  } catch {
    /* best effort */
  }
}

/**
 * Sync a remote host's TurnRecord (fetched via `mu hook turn <remoteKey> --json`) into the
 * local DB's `hook_turns` table under the local ssh pane's key so every hooks consumer reads
 * the local OSC 7501 stream joined with the remote Stop recorder's facts.
 */
export function syncTurnRecord(db: Db, key: PaneKey, turn: TurnRecord): void {
  db.transaction(() => {
    const old = read(db, key);
    // Never let an out-of-order delayed remote reply roll back turns in the same session.
    if (
      old !== undefined &&
      old.sessionId === turn.sessionId &&
      (turn.turns < old.turns || (turn.turns === old.turns && turn.updatedAt < old.updatedAt))
    ) {
      return;
    }
    db.prepare(`INSERT INTO hook_turns (rowid, pane_id, identity, session_id, turns, last_text,
      last_text_turn, generation_id, generation_settled, pending_generation_id, pending_text, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rowid) DO UPDATE SET identity=excluded.identity, session_id=excluded.session_id,
      turns=excluded.turns, last_text=excluded.last_text, last_text_turn=excluded.last_text_turn,
      generation_id=excluded.generation_id, generation_settled=excluded.generation_settled,
      pending_generation_id=excluded.pending_generation_id,
      pending_text=excluded.pending_text, updated_at=excluded.updated_at`).run(
      old?.rowId ?? null,
      key.paneId,
      key.identity,
      turn.sessionId,
      turn.turns,
      turn.lastText,
      turn.lastTextTurn,
      turn.generationId,
      turn.turns > 0 ? 1 : 0,
      null,
      turn.pendingText,
      turn.updatedAt,
    );
  }).immediate();
}

/** mu's mark of an answered failure: the `error` record's time, and the settled turns at that moment. */
export interface ErrorMark {
  errorSince: number;
  /** Settled turns when the mark was written; null: not known. */
  runs: number | null;
}

/**
 * The mark a retry left on this pane, or undefined. A reader cannot clear a vtmux record (only
 * the harness's `state=clear` does), so mu keeps its own: an `error` record older than the
 * mark's time was answered, a later one is new ({@link errorAnswered}).
 */
export function readErrorMark(db: Db, key: PaneKey): ErrorMark | undefined {
  const row = db
    .prepare(`SELECT error_since AS errorSince, acked_runs AS runs FROM hook_acks
    WHERE pane_id = ? AND (identity IS NULL OR ? IS NULL OR identity = ?)
    ORDER BY identity IS ? DESC, acked_at DESC, rowid DESC LIMIT 1`)
    .get(key.paneId, key.identity, key.identity, key.identity) as
    | { errorSince: number; runs: number | null }
    | undefined;
  return row;
}

/** {@link readErrorMark}'s time only. */
export function readErrorAck(db: Db, key: PaneKey): number | undefined {
  return readErrorMark(db, key)?.errorSince;
}

/**
 * Whether `mark` covers the `error` record stamped `errorAt` with `runs` settled turns now. Older
 * or equal-time records are covered, a later one is new. An equal time is the one ambiguous
 * case: the record's time has the multiplexer's resolution (a second on tmux), so a failure of
 * the retry inside the answered failure's own second carries the same time. It is told apart
 * only when a turn settled since the mark (the harness replaced the record to work, and the
 * count rose). A retry that fails again with no Stop, inside that second, still reads as
 * answered: telling it needs a failure counter written by the harness's own hook, which this
 * does not add (a sub-second API failure of a retry is the case; the next failure after any
 * turn or second is seen).
 */
export function errorAnswered(mark: ErrorMark, errorAt: number, runs: number | undefined): boolean {
  if (errorAt !== mark.errorSince) return errorAt < mark.errorSince;
  return mark.runs === null || runs === undefined || mark.runs === runs;
}

/**
 * Record that the `error` record stamped `errorSince` was answered, with the settled turns now.
 * False when it could not be written. Runs inside the caller's transaction when there is one.
 */
export function writeErrorAck(
  db: Db,
  key: PaneKey,
  errorSince: number,
  runs: number | null = null,
): boolean {
  try {
    db.prepare(`INSERT INTO hook_acks (pane_id, identity, error_since, acked_at, acked_runs)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (pane_id, COALESCE(identity, '')) DO UPDATE SET
      error_since = excluded.error_since, acked_at = excluded.acked_at,
      acked_runs = excluded.acked_runs`).run(
      key.paneId,
      key.identity,
      errorSince,
      Date.now(),
      runs,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Take the mark back: the retry it was written for definitely delivered nothing, so the failure
 * is unanswered again and the next scan retries it. Best effort (a mark that stays only delays
 * the retry to the harness's next failure); never throws.
 */
export function clearErrorAck(db: Db, key: PaneKey): void {
  try {
    db.prepare(
      "DELETE FROM hook_acks WHERE pane_id = ? AND COALESCE(identity, '') = COALESCE(?, '')",
    ).run(key.paneId, key.identity);
  } catch {
    /* best effort */
  }
}

/**
 * True when an `agent.send` op (any mode, as `recordSend` writes it) names
 * `agent` since its row was created: mu has told this incarnation something.
 * The `hooks` gate's first-prompt exemption needs the opposite (spec D4), and so
 * does a first-prompt harness's pane reading (`readHooksPaneResult`, with `confirmed`: only a send
 * whose ack was seen counts): idle with no turn row is "no session yet" until mu's first CONFIRMED
 * send, after which it is an idle pane (an interrupted first turn records no Stop). An unconfirmed
 * first send may still be starting up or sitting at a dialog, so it stays "no session yet".
 */
export function sentSinceSpawn(
  db: Db,
  agent: { name: string; workstreamName: string; createdAt: string },
  opts: { confirmed?: boolean } = {},
): boolean {
  const prefix = `agent send ${agent.name} (`;
  if (opts.confirmed !== true) {
    return (
      db
        .prepare(
          `SELECT 1 FROM ops WHERE entity = 'agent' AND key = ? AND intent = 'agent.send'
             AND created_at >= ? AND substr(payload, 1, ?) = ? LIMIT 1`,
        )
        .get(agent.workstreamName, agent.createdAt, prefix.length, prefix) !== undefined
    );
  }
  const rows = db
    .prepare(
      `SELECT payload FROM ops WHERE entity = 'agent' AND key = ? AND intent = 'agent.send'
         AND created_at >= ? AND substr(payload, 1, ?) = ? AND instr(payload, 'ack=confirmed') > 0`,
    )
    .all(agent.workstreamName, agent.createdAt, prefix.length, prefix) as { payload: string }[];
  return rows.some((r) => sendField(r.payload, "ack") === "confirmed");
}

/**
 * One `key=value` field of an `agent.send` op's payload, as `recordSend` writes it (`agent send
 * NAME (mode=… ack=… runs=… at=…, N bytes)`; an interrupt's ends `ack=confirmed, N bytes)`). The
 * single matcher for every reader of those ops (`sentSinceSpawn`, the gate's last send).
 */
export function sendField(payload: string, key: string): string | undefined {
  return new RegExp(`[ (]${key}=([^ ,)]+)`).exec(payload)?.[1];
}
