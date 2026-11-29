// mu — the ONE op → prose formatter.
//
// WHY THIS FILE EXISTS
//
// mu once rendered log lines by prefix-matching free prose: `classifyEventVerb`
// walked `EVENT_VERB_PREFIXES` looking for a leading two-word verb, and
// `CLAIM_EVENT_PREFIX` was bolted on because that matching kept breaking
//. Rewording any payload silently
// broke its renderer, and attribution had to be smuggled through a
// tab-delimited prefix so it could be parsed back out.
//
// Since v2-capture + v2-retire-log-shim, every op carries a structured
// `intent` ('task.close'), a natural `key` ('demo/t1'), and a JSON
// payload holding ONLY the columns that changed. So rendering is a
// lookup on intent, not a search through text. THIS FILE MUST NEVER
// STRING-MATCH A PAYLOAD to decide what an op is — that is the exact
// brittleness the ops log deletes. It reads `intent`, then pulls named fields
// out of the parsed payload.
//
// Layering: pure and colour-free. `src/cli/format.ts` adds picocolors
// for the terminal. It owns no prose logic — one formatter, shared by every
// surface (ROADMAP: no second render layer).

import type { LocalIntent } from "./logs.js";
import { formatPair, resolvePair } from "./tasks/status.js";

/** Every intent mu writes: the local ones (`emitEvent`, for changes no
 *  trigger can see) plus the capture-trigger ones (set via
 *  `withOpContext` around a portable-table mutation). */
export type CaptureIntent =
  | "task.add"
  | "task.update"
  | "task.note"
  | "task.delete"
  | "task.close"
  | "task.open"
  | "task.park"
  | "task.unpark"
  | "task.accept"
  | "task.reject"
  | "task.defer"
  | "task.claim"
  | "task.release"
  | "task.reap"
  | "task.block"
  | "task.unblock"
  | "task.reparent"
  | "workstream.init"
  | "workstream.teardown"
  // The settled-run close the executor applies (src/close-block.ts).
  | "close.apply"
  // Any write made through `mu sql`, on whichever portable table it hit.
  | "sql.write"
  // A delegate call's admission step (src/delegates.ts markDelegate): its
  // machine-local `delegate-state` op, and the task op a step may write.
  | "delegate.queued"
  | "delegate.starting"
  | "delegate.running"
  | "delegate.refused"
  // Typed records (schema 15): one whole-record put each.
  | "decision.record"
  | "landing.record";

export type KnownIntent = CaptureIntent | LocalIntent;

/** A log row, reduced to what rendering needs. Structural so both
 *  `LogRow` (the SDK shape) and raw op rows satisfy it. */
export interface RenderableOp {
  intent: string | null;
  /** `ops.entity`. */
  kind: string;
  /** `ops.key` — the natural key, verbatim. */
  key: string | null;
  payload: string;
  /** `ops.actor`. */
  source: string;
  op?: string;
}

/** Rendered op, split so callers can colour the verb independently.
 *  `subject` is the entity the line is about; `detail` is the
 *  human-readable consequence. */
export interface RenderedOp {
  /** Operator-facing verb, e.g. 'task close'. Colour this. */
  verb: string;
  /** The entity acted on, already stripped of workstream scope. */
  subject: string;
  /** What changed, in prose. May be empty. */
  detail: string;
}

// ─── payload access ────────────────────────────────────────────────────

/** Parse an op payload into a field bag. Tolerant by design: a payload
 *  that is not JSON (operator prose from `mu log "<text>"`) yields an empty
 *  bag rather than throwing, and the caller falls back to showing the
 *  text verbatim. */
function fields(payload: string): Record<string, unknown> {
  if (!payload.startsWith("{")) return {};
  try {
    const parsed: unknown = JSON.parse(payload);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function str(bag: Record<string, unknown>, key: string): string | undefined {
  const v = bag[key];
  return typeof v === "string" ? v : undefined;
}

function num(bag: Record<string, unknown>, key: string): number | undefined {
  const v = bag[key];
  return typeof v === "number" ? v : undefined;
}

/** Columns that are pure bookkeeping — never interesting on their own. */
const NOISE_FIELDS = new Set(["updated_at", "created_at"]);

/** Field names, in the order a human wants to read them. */
function changedFields(bag: Record<string, unknown>): string[] {
  return Object.keys(bag).filter((k) => !NOISE_FIELDS.has(k));
}

// ─── key parsing ───────────────────────────────────────────────────────

/**
 * Split a natural key into workstream + local part.
 *
 *   'demo'                 -> { workstream: 'demo' }
 *   'demo/t1'              -> { workstream: 'demo', local: 't1' }
 *   'demo/t1#3'            -> { workstream: 'demo', local: 't1', note: '3' }
 *   'demo/a->demo/b'       -> { workstream: 'demo', local: 'a', to: 'b' }
 */
export function parseOpKey(key: string | null): {
  workstream?: string;
  local?: string;
  note?: string;
  to?: string;
} {
  if (key === null || key === "") return {};
  // Edge keys are '<ws>/<from>-><ws>/<to>'.
  const arrow = key.indexOf("->");
  if (arrow !== -1) {
    const from = parseOpKey(key.slice(0, arrow));
    const to = parseOpKey(key.slice(arrow + 2));
    const out: { workstream?: string; local?: string; to?: string } = {};
    if (from.workstream !== undefined) out.workstream = from.workstream;
    if (from.local !== undefined) out.local = from.local;
    if (to.local !== undefined) out.to = to.local;
    return out;
  }
  const slash = key.indexOf("/");
  if (slash === -1) return { workstream: key };
  const workstream = key.slice(0, slash);
  const rest = key.slice(slash + 1);
  const hash = rest.indexOf("#");
  if (hash === -1) return { workstream, local: rest };
  return { workstream, local: rest.slice(0, hash), note: rest.slice(hash + 1) };
}

// ─── the formatter ─────────────────────────────────────────────────────

/** Human verb per intent. Space-separated so it reads as a command,
 *  matching how operators talk about these ('task close', not
 *  'task.close'). */
const VERBS: Record<KnownIntent, string> = {
  "task.add": "task add",
  "task.update": "task update",
  "task.note": "task note",
  "task.delete": "task delete",
  "task.close": "task close",
  "close.apply": "close apply",
  "task.open": "task open",
  "task.park": "task park",
  "task.unpark": "task unpark",
  "task.accept": "task accept",
  "task.reject": "task reject",
  "task.defer": "task defer",
  "task.claim": "task claim",
  "task.release": "task release",
  "task.reap": "task reap",
  "task.block": "task block",
  "task.unblock": "task unblock",
  "task.reparent": "task reparent",
  "workstream.init": "workstream init",
  "workstream.teardown": "workstream teardown",
  "sql.write": "sql write",
  "delegate.queued": "delegate queued",
  "delegate.starting": "delegate starting",
  "delegate.running": "delegate running",
  "delegate.refused": "delegate refused",
  "decision.record": "decision record",
  "landing.record": "landing record",
  "agent.spawn": "agent spawn",
  "agent.spawn_failed": "agent spawn failed",
  "agent.close": "agent close",
  "agent.adopt": "agent adopt",
  "agent.reattach": "agent reattach",
  "agent.kick": "agent kick",
  "agent.send": "agent send",
  "agent.abort": "agent abort",
  "agent.model": "agent model",
  // Payload prose reads "agent stalled ..."; keep the verb matching it
  // so the emitted text is not printed with a second, different verb.
  "agent.stall": "agent stalled",
  "host.acquire": "host acquire",
  "host.release": "host release",
  "host.exec": "host exec",
};

/** Every intent this formatter knows, derived from the verb table so
 *  the two can't drift. */
export const KNOWN_INTENTS: readonly KnownIntent[] = Object.keys(VERBS) as KnownIntent[];

/** Every operator-facing verb the formatter can emit. Exported so audits
 *  can check "this emitter's verb is declared" without re-deriving it
 *  from the intent — the two are deliberately not always identical
 *  (`agent.stall` renders as "agent stalled", matching its payload). */
export const KNOWN_VERBS: readonly string[] = Object.values(VERBS);

function isKnownIntent(intent: string): intent is KnownIntent {
  return Object.hasOwn(VERBS, intent);
}

/**
 * Render one op as prose.
 *
 * Returns null when the row is not a rendered op at all — operator prose
 * from `mu log "<text>"` / a `--kind` ledger, which has no intent and
 * should be shown verbatim. Callers print `payload` in that case.
 */
export function renderOp(row: RenderableOp): RenderedOp | null {
  const intent = row.intent;
  if (intent === null) return null;

  // A bare status set (`setTaskStatus` with no more specific verb) uses
  // 'task.set-<status>' via intentIfUnset. Normalise it here rather than
  // enumerating six more table entries.
  const setPrefix = "task.set-";
  if (intent.startsWith(setPrefix)) {
    const status = intent.slice(setPrefix.length).toUpperCase();
    const { local } = parseOpKey(row.key);
    return { verb: "task status", subject: local ?? "", detail: `\u2192 ${status}` };
  }

  if (!isKnownIntent(intent)) {
    // An intent this build does not know: written by a NEWER mu (ingested
    // from a peer's segment) or by a retired one ('migrate.*',
    // 'workstream.destroy', ...). Say only what the op row itself says:
    // the op (put or del), the key, the intent and entity verbatim, and the
    // NAMES of the changed columns. Never turn the intent into a command
    // verb ('workstream.delete' + op=put is not a delete), and never print a
    // JSON payload. A prose payload is the only information such a line
    // carries, so it follows. Not a throw: sync is never blocked by a
    // rendering gap.
    const parts = [`intent=${intent}`, `kind=${row.kind}`];
    if (row.payload.startsWith("{")) {
      const patch = changedFields(fields(row.payload));
      if (patch.length > 0) parts.push(`patch=${patch.join(",")}`);
    } else if (row.payload !== "") {
      parts.push(`: ${oneLine(row.payload)}`);
    }
    return {
      verb: row.op === undefined ? "op" : `op ${row.op}`,
      subject: row.key ?? "",
      detail: parts.join(" "),
    };
  }
  // A note written inside another verb's op group (the close's evidence
  // note carries intent task.close) is still a note line.
  if (row.kind === "note" && row.op !== "del") return renderKnown(row, "task.note");
  return renderKnown(row, intent);
}

/** Split from `renderOp` so the switch is this function's ONLY exit
 *  path: that is what makes TS treat it as exhaustive and reject a
 *  missing `KnownIntent` case at COMPILE time (TS2366), instead of
 *  silently falling through to a runtime default. */
function renderKnown(row: RenderableOp, intent: KnownIntent): RenderedOp {
  const bag = fields(row.payload);
  const key = parseOpKey(row.key);
  const subject = key.local ?? key.workstream ?? "";
  const deleted = row.op === "del";

  // Exhaustive switch over the closed union: adding an intent to VERBS
  // without handling it here is a COMPILE error, not a runtime fallback.
  switch (intent) {
    case "task.add": {
      const impact = num(bag, "impact");
      const effort = num(bag, "effort_days");
      const title = str(bag, "title");
      const bits: string[] = [];
      if (title !== undefined) bits.push(`"${title}"`);
      if (impact !== undefined) bits.push(`impact=${impact}`);
      if (effort !== undefined) bits.push(`effort=${effort}`);
      return { verb: VERBS[intent], subject, detail: bits.join(" ") };
    }
    case "task.update": {
      const changed = changedFields(bag);
      const detail = changed
        .map((f) => {
          const v = bag[f];
          return typeof v === "object" ? f : `${f}=${String(v)}`;
        })
        .join(" ");
      // A payload of only updated_at is a parent-row touch (a note or
      // edge bumped its task). Say so rather than printing nothing.
      return { verb: VERBS[intent], subject, detail: detail === "" ? "(touched)" : detail };
    }
    case "task.note": {
      const author = str(bag, "author");
      const content = str(bag, "content") ?? "";
      const n = key.note;
      const head = n === undefined ? "" : `#${n} `;
      const by = author === undefined || author === "" ? "" : ` by ${author}`;
      return { verb: VERBS[intent], subject, detail: `${head}${oneLine(content)}${by}` };
    }
    case "task.delete":
      // Always a tombstone (op='del'), so the payload is '{}' — there is
      // nothing to report beyond the fact of it.
      return { verb: VERBS[intent], subject, detail: "" };
    case "task.close":
    case "close.apply":
    case "task.open":
    case "task.reject":
    case "task.defer": {
      const status = str(bag, "status");
      return {
        verb: VERBS[intent],
        subject,
        detail: status === undefined ? "" : `→ ${pairText(bag, status)}`,
      };
    }
    case "task.park":
    case "task.unpark":
    case "task.accept": {
      // All three stay OPEN, so the payload carries only the substate.
      const detail = str(bag, "substate") === undefined ? "" : `→ ${pairText(bag, "OPEN")}`;
      return { verb: VERBS[intent], subject, detail };
    }
    case "task.claim": {
      // The payload cannot name the actor on the `--self` path (owner_id
      // stays NULL by design), so attribution comes from ops.actor.
      const by = row.source === "" ? "" : `by ${row.source}`;
      const status = str(bag, "status");
      const tail = status === undefined ? "" : ` → ${status}`;
      return { verb: VERBS[intent], subject, detail: `${by}${tail}` };
    }
    case "task.release":
    case "task.reap": {
      const status = str(bag, "status");
      const bits: string[] = [];
      if (Object.hasOwn(bag, "owner_id") && bag.owner_id === null) bits.push("owner cleared");
      if (status !== undefined) bits.push(`→ ${status}`);
      return { verb: VERBS[intent], subject, detail: bits.join(" ") };
    }
    case "task.block":
    case "task.unblock":
    case "task.reparent": {
      // Edge ops carry the pair in the key; the task-row op that shares
      // the group is just a touch.
      if (key.to !== undefined) {
        const dir = intent === "task.unblock" ? "no longer blocks" : "blocks";
        return { verb: VERBS[intent], subject, detail: `${dir} ${key.to}` };
      }
      return { verb: VERBS[intent], subject, detail: deleted ? "(edge removed)" : "(touched)" };
    }
    case "workstream.init":
      return { verb: VERBS[intent], subject, detail: "" };
    case "workstream.teardown":
      return {
        verb: VERBS[intent],
        subject,
        detail: key.local === undefined ? "" : "(cascaded)",
      };
    case "sql.write": {
      // A raw write can hit any portable table, so name the entity and
      // the changed columns (values truncated: a note body is free text).
      if (deleted) return { verb: VERBS[intent], subject, detail: `${row.kind} deleted` };
      const edge = key.to === undefined ? "" : ` -> ${key.to}`;
      const changed = changedFields(bag)
        .map((f) => {
          const v = bag[f];
          return typeof v === "object" && v !== null ? f : `${f}=${oneLine(String(v))}`;
        })
        .join(" ");
      return {
        verb: VERBS[intent],
        subject,
        detail: `${row.kind}${edge} ${changed === "" ? "(touched)" : changed}`,
      };
    }
    case "delegate.queued":
    case "delegate.starting":
    case "delegate.running":
    case "delegate.refused": {
      // The machine-local `delegate-state` op names the transition; the task op
      // a step writes (starting: todo, refused: parked) is a status pair.
      if (row.kind === "delegate-state") {
        const from = str(bag, "from");
        const to = str(bag, "to");
        const call = str(bag, "call_id");
        const bits: string[] = [];
        if (from !== undefined && to !== undefined) bits.push(`${from} → ${to}`);
        if (call !== undefined) bits.push(`(call ${oneLine(call)})`);
        return { verb: VERBS[intent], subject, detail: bits.join(" ") };
      }
      const status =
        str(bag, "status") ?? (str(bag, "substate") === undefined ? undefined : "OPEN");
      return {
        verb: VERBS[intent],
        subject,
        detail: status === undefined ? "" : `→ ${pairText(bag, status)}`,
      };
    }
    case "decision.record": {
      // Key '<goal key>#<decision id>'; the body is the whole record.
      const bits: string[] = [];
      const setId = str(bag, "setId");
      if (setId !== undefined) bits.push(`set ${oneLine(setId)}`);
      if (key.note !== undefined) bits.push(key.note.slice(0, 12));
      const candidates = bag.candidates;
      if (Array.isArray(candidates)) bits.push(`${candidates.length} candidates`);
      const dispositions = bag.dispositions;
      if (Array.isArray(dispositions)) {
        const counts = new Map<string, number>();
        for (const d of dispositions) {
          const verdict =
            d !== null && typeof d === "object"
              ? (d as Record<string, unknown>).verdict
              : undefined;
          if (typeof verdict === "string") counts.set(verdict, (counts.get(verdict) ?? 0) + 1);
        }
        const tally = ["keep", "drop", "defer"]
          .filter((v) => counts.has(v))
          .map((v) => `${v} ${counts.get(v)}`);
        if (tally.length > 0) bits.push(`(${tally.join(", ")})`);
      }
      return { verb: VERBS[intent], subject, detail: withAuthor(bits, bag) };
    }
    case "landing.record": {
      // Key '<unit key>#<receipt id>'; the body is the whole receipt.
      const bits: string[] = [];
      const landed = str(bag, "landedSha");
      const target = str(bag, "targetRef");
      const mode = str(bag, "mode");
      if (landed !== undefined) bits.push(oneLine(landed).slice(0, 12));
      if (target !== undefined) bits.push(`→ ${oneLine(target).replace(/^refs\/heads\//, "")}`);
      if (mode !== undefined) bits.push(`(${oneLine(mode)})`);
      if (bits.length === 0 && key.note !== undefined) bits.push(key.note.slice(0, 12));
      return { verb: VERBS[intent], subject, detail: withAuthor(bits, bag) };
    }
    // Local intents: no trigger can see these, so `emitEvent` wrote the
    // payload as prose. It is already human-readable — show it as the
    // detail rather than inventing a second phrasing. The leading verb
    // is stripped so it is not printed twice.
    case "agent.spawn":
    case "agent.spawn_failed":
    case "agent.close":
    case "agent.adopt":
    case "agent.reattach":
    case "agent.kick":
    case "agent.send":
    case "agent.abort":
    case "agent.model":
    case "agent.stall":
    case "host.acquire":
    case "host.release":
    case "host.exec": {
      const verb = VERBS[intent];
      // These payloads are prose by construction (emitEvent writes them).
      // Guard anyway: a JSON payload here would otherwise be dumped raw
      // into the line, and "no raw JSON in mu log" is a hard property.
      // agent.close carries its prose in `text` beside the landing (src/worktree.ts closePayload).
      const text = str(bag, "text");
      if (row.payload.startsWith("{") && text === undefined) {
        const named = str(bag, "name") ?? subject;
        return { verb, subject: named, detail: changedFields(bag).join(" ") };
      }
      const said = text ?? row.payload;
      const prose = said.startsWith(verb) ? said.slice(verb.length).trim() : said;
      const firstSpace = prose.indexOf(" ");
      const name = firstSpace === -1 ? prose : prose.slice(0, firstSpace);
      const rest = firstSpace === -1 ? "" : prose.slice(firstSpace + 1).trim();
      return { verb, subject: name, detail: rest };
    }
  }
}

/** `bits` joined, then "by <author>" when the record names one. */
function withAuthor(bits: string[], bag: Record<string, unknown>): string {
  const author = str(bag, "author");
  const by = author === undefined || author === "" ? [] : [`by ${oneLine(author)}`];
  return [...bits, ...by].join(" ");
}

/** "CLOSED/wontfix", or bare "CLOSED" for a default substate. */
function pairText(bag: Record<string, unknown>, status: string): string {
  const pair = resolvePair(status, str(bag, "substate"));
  return pair === null ? status : formatPair(pair);
}

/** Collapse whitespace so free text is one line. Never shortens it: a record's
 *  length is bounded (and its cut counted) at the output boundary, not here. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Render an op as a single plain-text string. The convenience form for
 * callers that don't colour the verb separately (JSON `rendered` field,
 * TUI cards with their own column layout).
 */
export function renderOpLine(row: RenderableOp): string {
  const r = renderOp(row);
  if (r === null) return row.payload;
  return [r.verb, r.subject, r.detail].filter((s) => s !== "").join(" ");
}

/**
 * The entity a row is about, for building a "show me this" command.
 * Reads `intent` + `key`, never prose.
 */
export function opSubject(row: RenderableOp): { kind: "task" | "agent"; id: string } | null {
  const intent = row.intent;
  if (intent === null) return null;
  const { local } = parseOpKey(row.key);
  if (intent.startsWith("task.") && local !== undefined && local !== "") {
    return { kind: "task", id: local };
  }
  if (intent.startsWith("agent.") && isKnownIntent(intent)) {
    const r = renderOp(row);
    if (r !== null && r.subject !== "") return { kind: "agent", id: r.subject };
  }
  return null;
}
