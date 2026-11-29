// Machine-local turn facts absent from OSC 7501, keyed by pane and mux server.
// A legacy null identity can match a row without proving server ownership.
import type { Db } from "./db.js";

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
  return db
    .prepare(`SELECT rowid AS rowId, identity, generation_settled AS generationSettled, session_id AS sessionId, turns,
    last_text AS lastText, last_text_turn AS lastTextTurn, updated_at AS updatedAt,
    generation_id AS generationId, pending_generation_id AS pendingGenerationId,
    pending_text AS pendingText FROM hook_turns
    WHERE pane_id = ? AND (identity IS NULL OR ? IS NULL OR identity = ?)
    ORDER BY identity IS ? DESC, updated_at DESC, rowid DESC LIMIT 1`)
    .get(key.paneId, key.identity, key.identity, key.identity) as StoredRecord | undefined;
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

function update(db: Db, key: PaneKey, payload: unknown, stop: boolean, settled: boolean): void {
  const p = payloadOf(payload);
  const sessionId = text(p.session_id);
  if (sessionId === null) return;
  db.transaction(() => {
    const old = read(db, key);
    const row: StoredRecord =
      old?.sessionId === sessionId
        ? old
        : {
            rowId: old?.rowId ?? null,
            identity: old?.identity ?? key.identity,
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
    row.identity = key.identity ?? row.identity;
    const generation = text(p.generation_id);
    if (stop) {
      if (settled) row.turns += 1;
      row.generationId = generation;
      row.generationSettled = settled ? 1 : 0;
      const direct = typeof p.last_assistant_message === "string" ? p.last_assistant_message : null;
      const pending =
        generation !== null && row.pendingGenerationId === generation ? row.pendingText : null;
      if (direct !== null || pending !== null) {
        row.lastText = direct ?? pending;
        row.lastTextTurn = settled ? row.turns : null;
      }
      if (pending !== null) {
        row.pendingText = null;
        row.pendingGenerationId = null;
      }
    } else if (generation !== null && typeof p.text === "string") {
      if (generation === row.generationId) {
        row.lastText = p.text;
        row.lastTextTurn = row.generationSettled ? row.turns : null;
      } else {
        row.pendingGenerationId = generation;
        row.pendingText = p.text;
      }
    }
    row.updatedAt = Date.now();
    db.prepare(`INSERT INTO hook_turns (rowid, pane_id, identity, session_id, turns, last_text,
      last_text_turn, generation_id, generation_settled, pending_generation_id, pending_text, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rowid) DO UPDATE SET identity=excluded.identity, session_id=excluded.session_id,
      turns=excluded.turns, last_text=excluded.last_text, last_text_turn=excluded.last_text_turn,
      generation_id=excluded.generation_id, generation_settled=excluded.generation_settled,
      pending_generation_id=excluded.pending_generation_id,
      pending_text=excluded.pending_text, updated_at=excluded.updated_at`).run(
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
  }).immediate();
}

/** A blocked Stop updates text but continues the current turn. Never fails a hook. */
export function recordStop(
  db: Db,
  key: PaneKey,
  payload: unknown,
  opts: { settled?: boolean } = {},
): void {
  try {
    update(db, key, payload, true, opts.settled !== false);
  } catch {
    /* best effort */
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
 * The `error` record time (OSC 7501 `state_time`, epoch ms) a retry acknowledged on this pane,
 * or undefined. A reader cannot clear a vtmux record (only the harness's `state=clear` does),
 * so mu keeps its own mark: an error at or before it was answered, a later one is new.
 */
export function readErrorAck(db: Db, key: PaneKey): number | undefined {
  const row = db
    .prepare(`SELECT error_since AS errorSince FROM hook_acks
    WHERE pane_id = ? AND (identity IS NULL OR ? IS NULL OR identity = ?)
    ORDER BY identity IS ? DESC, acked_at DESC, rowid DESC LIMIT 1`)
    .get(key.paneId, key.identity, key.identity, key.identity) as
    | { errorSince: number }
    | undefined;
  return row?.errorSince;
}

/** Record that the `error` record stamped `errorSince` was answered. False when it could not be written. */
export function writeErrorAck(db: Db, key: PaneKey, errorSince: number): boolean {
  try {
    db.prepare(`INSERT INTO hook_acks (pane_id, identity, error_since, acked_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (pane_id, COALESCE(identity, '')) DO UPDATE SET
      error_since = excluded.error_since, acked_at = excluded.acked_at`).run(
      key.paneId,
      key.identity,
      errorSince,
      Date.now(),
    );
    return true;
  } catch {
    return false;
  }
}
