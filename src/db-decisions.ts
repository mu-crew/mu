// mu — DDL spliced into CURRENT_SCHEMA at schema 15 (sync v3, slice 4): the two
// portable typed-record tables and the machine-local action journal. Data only.
//
// decision_sets / landing_receipts: one row per put OCCURRENCE of a typed
// record. The HLC is the occurrence, not part of the body or its content id,
// so the same body at two HLCs is one logical record with two witnesses.
// `body_json` is the canonical wire body (arrays and objects as such). WITHOUT
// ROWID: the composite primary key is the only identity, and the capture
// guards (src/capture.ts) check it, never a rowid. No foreign keys: a record
// outlives the task it is scoped to (live reads filter by the task horizon).
//
// action_receipts: one row per tagged action (`--action-id`), the replay and
// crash-recovery journal of `delegates register`, `agent spawn` and `task
// note`. Machine-local, never captured, and lost by a rebuild (rebuild's
// UNREBUILDABLE_TABLES). No foreign keys: it must outlive the agent, task or
// delegate row it names.

const sqlList = (xs: readonly string[]): string => xs.map((x) => `'${x}'`).join(", ");

/** The verbs an action receipt journals (`action_receipts.verb`). */
export const ACTION_VERBS = ["delegate.register", "agent.spawn", "task.note"] as const;
export type ActionVerb = (typeof ACTION_VERBS)[number];

/** An action receipt's state (`action_receipts.state`). */
export const ACTION_RECEIPT_STATES = ["pending", "done", "failed", "unknown"] as const;
export type ActionReceiptState = (typeof ACTION_RECEIPT_STATES)[number];

/** A tagged spawn's durable phase (`action_receipts.spawn_phase`). */
export const SPAWN_PHASES = ["reserved", "spawned", "sending"] as const;
export type SpawnPhase = (typeof SPAWN_PHASES)[number];

export const TYPED_RECORDS_DDL = `
-- decision_sets: typed decision revisions (portable). One row per put occurrence.
CREATE TABLE IF NOT EXISTS decision_sets (
  goal_key    TEXT NOT NULL,
  decision_id TEXT NOT NULL,
  hlc         TEXT NOT NULL,
  body_json   TEXT NOT NULL CHECK (json_type(body_json) = 'object'),
  PRIMARY KEY (goal_key, decision_id, hlc)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_decision_sets_scope
  ON decision_sets (goal_key, json_extract(body_json, '$.setId'), hlc);

-- landing_receipts: typed landing receipts (portable). One row per put occurrence.
CREATE TABLE IF NOT EXISTS landing_receipts (
  unit_key   TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  hlc        TEXT NOT NULL,
  body_json  TEXT NOT NULL CHECK (json_type(body_json) = 'object'),
  PRIMARY KEY (unit_key, receipt_id, hlc)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_landing_receipts_completion
  ON landing_receipts (unit_key, json_extract(body_json, '$.completion'), hlc);
`;

export const ACTION_RECEIPTS_DDL = `
-- action_receipts: the journal of tagged actions (machine-local, no FK, never captured).
CREATE TABLE IF NOT EXISTS action_receipts (
  action_id           TEXT PRIMARY KEY NOT NULL,
  verb                TEXT NOT NULL CHECK (verb IN (${sqlList(ACTION_VERBS)})),
  target_key          TEXT NOT NULL,
  request_sha         TEXT NOT NULL,
  action_context      TEXT NOT NULL,
  state               TEXT NOT NULL CHECK (state IN (${sqlList(ACTION_RECEIPT_STATES)})),
  result_json         TEXT,
  error_code          TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  spawn_phase         TEXT CHECK (spawn_phase IS NULL OR spawn_phase IN (${sqlList(SPAWN_PHASES)})),
  agent_key           TEXT,     -- the allocated '<workstream>/<name>'
  agent_id            INTEGER,  -- its registry incarnation (agents.id)
  pane_id             TEXT,
  pane_identity       TEXT,
  msg_id              TEXT,     -- the first delivery's message id, preallocated
  transport           TEXT,
  spawn_evidence_json TEXT      -- what recovery needs; never the prompt
);
`;
