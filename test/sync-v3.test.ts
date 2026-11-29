// Sync v3 (slice 4, unit M4): the v3 segment line, one op-identity
// comparator on every ingest path, typed-record projection, and rebuild/drift
// over the typed tables.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actionContextJson } from "../src/action-context.js";
import { applyOp, type Op, TypedOpInvalidError } from "../src/apply.js";
import { type Db, openDb } from "../src/db.js";
import { typedRecordId } from "../src/decisions.js";
import { checkCheapDriftInvariant, checkDrift } from "../src/drift.js";
import { nextHlc } from "../src/hlc.js";
import { withCaptureSuppressed, withOpContext } from "../src/op-context.js";
import { rebuildInto } from "../src/rebuild.js";
import { OpConflictError } from "../src/segment-compare.js";
import {
  applyIncomingOp,
  decodeLine,
  discoverPeers,
  encodeSegmentLine,
  flushSegment,
  ingestSegment,
  localMachineId,
  resetWatermark,
  SEGMENT_FORMAT_VERSION,
  SEGMENT_READ_VERSIONS,
  segmentPath,
} from "../src/segments.js";
import { ingestFromDb } from "../src/sync.js";
import { addTask } from "../src/tasks/edit.js";
import { ensureWorkstream } from "../src/workstream.js";
import { rmFixtureDir } from "./_fs.js";

const CTX = {
  actionId: "0b6c6b6e-6f43-4a0e-9d5c-1d8f3e0a2b11",
  initiator: "mural:install-1",
  onBehalfOf: null,
  origin: { kind: "task", task: "demo/goal" },
} as const;
const HEX = (c: string): string => c.repeat(64);

let tempDir: string;
let dir: string;
let a: Db;
let b: Db;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "mu-sync-v3-"));
  dir = join(tempDir, "sync");
  mkdirSync(dir, { recursive: true });
  a = openDb({ path: join(tempDir, "a.db") });
  b = openDb({ path: join(tempDir, "b.db") });
});

afterEach(() => {
  for (const db of [a, b]) {
    try {
      db.close();
    } catch {}
  }
  rmFixtureDir(tempDir);
});

const linesOf = (path: string): string[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l !== "");
const segA = (): string => segmentPath(dir, localMachineId(a));
const peerOfA = () => {
  const peer = discoverPeers(dir, localMachineId(b)).find((p) => !p.conflictCopy);
  if (peer === undefined) throw new Error("expected a peer");
  return peer;
};
const ctxOf = (db: Db, hlc: string): string | null =>
  (db.prepare("SELECT action_context AS c FROM ops WHERE hlc = ?").get(hlc) as { c: string | null })
    .c;
const seed = (db: Db, ...ids: string[]): void => {
  ensureWorkstream(db, "demo");
  for (const id of ids) addTask(db, { workstream: "demo", localId: id, title: id });
};

/** A valid stored decision body (the writer's canonical form). */
const decisionBody = (setId: string): Record<string, unknown> => ({
  setId,
  parents: [],
  candidates: ["task:demo/a"],
  dispositions: [{ ref: "task:demo/a", verdict: "keep", reason: "" }],
  evidence: [],
  rationale: "only arm",
  author: "w",
  legacyNote: null,
});

/** A valid stored landing body. */
const landingBody = (mode: "ancestor" | "attested"): Record<string, unknown> => ({
  completion: "001764000000000.000000.m",
  targetRef: "refs/heads/main",
  targetSha: HEX("c").slice(0, 40),
  baseSha: HEX("b").slice(0, 40),
  sourceSha: HEX(mode === "ancestor" ? "c" : "d").slice(0, 40),
  landedSha: HEX("c").slice(0, 40),
  mode,
  author: "w",
  legacyNote: null,
});

/** The typed writer contract (M1): reserve an HLC, insert under the intent.
 *  Returns the occurrence HLC and the content id. */
const recordTyped = (
  db: Db,
  table: "decision_sets" | "landing_receipts",
  scope: string,
  body: Record<string, unknown>,
): { hlc: string; id: string } => {
  const [intent, cols, entity] =
    table === "decision_sets"
      ? (["decision.record", "goal_key, decision_id", "decision"] as const)
      : (["landing.record", "unit_key, receipt_id", "landing"] as const);
  const id = typedRecordId(entity, scope, body);
  const hlc = withOpContext(db, { intent, actor: "w", actionContext: CTX }, () => {
    const hlc = nextHlc(db);
    db.prepare(`INSERT INTO ${table} (${cols}, hlc, body_json) VALUES (?, ?, ?, ?)`).run(
      scope,
      id,
      hlc,
      JSON.stringify(body),
    );
    return hlc;
  });
  return { hlc, id };
};

const peerOp = (over: Partial<Op> = {}): Op => ({
  hlc: `${String(Date.now()).padStart(15, "0")}.000001.peer-m`,
  machineId: "peer-m",
  groupId: "g1",
  actor: "p",
  intent: "task.add",
  entity: "task",
  key: "demo/x",
  op: "put",
  payload: JSON.stringify({ title: "X", status: "OPEN", created_at: "2026-01-01T00:00:00Z" }),
  ...over,
});

describe("v3 line framing", () => {
  it("writes v3, reads v2 and v3", () => {
    expect(SEGMENT_FORMAT_VERSION).toBe(3);
    expect(SEGMENT_READ_VERSIONS).toEqual([2, 3]);
  });

  it("a v3 line carries actionContext before payload, covered by the crc", () => {
    const op = {
      hlc: "000000000000001.000000.m",
      machineId: "m",
      groupId: "g",
      intent: "task.note",
      actor: "x",
      entity: "note",
      key: "demo/a#1",
      op: "put" as const,
      payload: '{"content":"hi"}',
      actionContext: actionContextJson(CTX as never),
    };
    const raw = encodeSegmentLine(op);
    expect(raw).toContain(`"op":"put","actionContext":{"actionId":`);
    expect(raw.indexOf('"actionContext"')).toBeLessThan(raw.indexOf('"payload"'));
    const d = decodeLine(raw);
    expect(d.ok && d.actionContext).toBe(actionContextJson(CTX as never));
    // Tamper the context: the crc catches it.
    const tampered = raw.replace("mural:install-1", "mural:install-2");
    expect(decodeLine(tampered)).toMatchObject({ ok: false, kind: "crc-mismatch" });
    // Explicit no-context is JSON null, not legacy absence.
    const none = decodeLine(encodeSegmentLine({ ...op, actionContext: null }));
    expect(none.ok && none.actionContext).toBe("null");
  });

  it("a v2 line keeps its v2 bytes and reads as legacy absence; a v3 line without the field is malformed", () => {
    const op = {
      hlc: "000000000000001.000000.m",
      machineId: "m",
      groupId: "g",
      intent: null,
      actor: null,
      entity: "task",
      key: "demo/a",
      op: "put" as const,
      payload: '{"title":"A"}',
    };
    const v2 = encodeSegmentLine(op, 2);
    expect(v2).not.toContain("actionContext");
    const d = decodeLine(v2);
    expect(d.ok && d.actionContext).toBeNull();
    const stripped = encodeSegmentLine(op).replace('"actionContext":null,', "");
    expect(decodeLine(stripped)).toMatchObject({ ok: false, kind: "malformed-shape" });
    const badShape = encodeSegmentLine(op).replace('"actionContext":null', '"actionContext":"x"');
    expect(decodeLine(badShape)).toMatchObject({ ok: false, kind: "malformed-shape" });
  });
});

describe("mixed v2 + v3 segment", () => {
  it("ingests both; v2 ops store legacy NULL, v3 explicit context", async () => {
    seed(a, "t1");
    withOpContext(a, { intent: "task.add", actionContext: CTX }, () =>
      addTask(a, { workstream: "demo", localId: "t2", title: "t2" }),
    );
    await flushSegment(a, dir);
    const lines = linesOf(segA());
    // Rewrite the first line as v2, as an older writer left it.
    const first = decodeLine(lines[0] ?? "");
    if (!first.ok) throw new Error("setup");
    lines[0] = encodeSegmentLine(
      {
        hlc: first.line.hlc,
        machineId: first.line.machine,
        groupId: first.line.group,
        intent: first.line.intent,
        actor: first.line.actor,
        entity: first.line.entity,
        key: first.line.key,
        op: first.line.op,
        payload: first.payloadText,
      },
      2,
    );
    writeFileSync(segA(), `${lines.join("\n")}\n`);
    rmSync(segA().replace(/\.jsonl$/, ".manifest"), { force: true });

    const r = ingestSegment(b, peerOfA());
    expect(r.defects).toEqual([]);
    expect(r.watermark).toBe(lines.length);
    expect(ctxOf(b, first.line.hlc)).toBeNull();
    const t2 = a.prepare("SELECT hlc FROM ops WHERE key = 'demo/t2' AND entity = 'task'").get() as {
      hlc: string;
    };
    expect(ctxOf(b, t2.hlc)).toBe(actionContextJson(CTX as never));

    // One-way enrichment: a v3 copy of the v2 line fills the legacy NULL.
    resetWatermark(b, peerOfA().watermarkKey ?? "");
    writeFileSync(segA(), ""); // regenerated below, all v3
    await flushSegment(a, dir, { verify: true });
    expect(ingestSegment(b, peerOfA()).defects).toEqual([]);
    expect(ctxOf(b, first.line.hlc)).not.toBeNull();
  });
});

describe("one comparator on every existing (machine_id, hlc)", () => {
  it("identical delivery is a no-op; a body conflict throws", () => {
    seed(b);
    const op = peerOp();
    expect(applyIncomingOp(b, op).changed).toBe(true);
    expect(applyIncomingOp(b, op).changed).toBe(false);
    expect(() => applyIncomingOp(b, { ...op, payload: JSON.stringify({ title: "Y" }) })).toThrow(
      OpConflictError,
    );
    expect(() => applyIncomingOp(b, { ...op, groupId: "g2" })).toThrow(OpConflictError);
    expect(() => applyIncomingOp(b, { ...op, intent: "task.edit" })).toThrow(OpConflictError);
  });

  it("context: legacy NULL is enriched once, never erased; two explicit values must match", () => {
    const op = peerOp();
    applyIncomingOp(b, op); // legacy (no actionContext)
    expect(ctxOf(b, op.hlc)).toBeNull();
    applyIncomingOp(b, { ...op, actionContext: "null" });
    expect(ctxOf(b, op.hlc)).toBe("null");
    applyIncomingOp(b, op); // a legacy read never erases it
    expect(ctxOf(b, op.hlc)).toBe("null");
    expect(() =>
      applyIncomingOp(b, { ...op, actionContext: actionContextJson(CTX as never) }),
    ).toThrow(OpConflictError);
  });

  it("note del: a compacted {} on either side matches; a put or another key does not", () => {
    const full = JSON.stringify({ author: "x", content: "c", created_at: "2026-01-01T00:00:00Z" });
    const del = peerOp({ entity: "note", key: "demo/x#1", op: "del", payload: full });
    applyIncomingOp(b, del);
    // Receiver compacted.
    b.prepare("UPDATE ops SET payload = '{}' WHERE hlc = ?").run(del.hlc);
    expect(applyIncomingOp(b, del).changed).toBe(false);
    expect(
      (b.prepare("SELECT payload FROM ops WHERE hlc = ?").get(del.hlc) as { payload: string })
        .payload,
    ).toBe("{}");
    // Sender compacted.
    const del2 = { ...del, hlc: del.hlc.replace(".000001.", ".000002."), payload: full };
    applyIncomingOp(b, del2);
    expect(applyIncomingOp(b, { ...del2, payload: "{}" }).changed).toBe(false);
    // Not a put, not another key.
    const put = peerOp({
      entity: "note",
      key: "demo/x#2",
      hlc: del.hlc.replace(".000001.", ".000003."),
      payload: full,
    });
    applyIncomingOp(b, put);
    expect(() => applyIncomingOp(b, { ...put, payload: "{}" })).toThrow(OpConflictError);
    expect(() => applyIncomingOp(b, { ...del2, key: "demo/x#9", payload: "{}" })).toThrow(
      OpConflictError,
    );
  });

  it("monotonic ingest: a conflicting line is a defect; the good prefix and watermark commit", async () => {
    seed(a, "t1", "t2", "t3");
    await flushSegment(a, dir);
    const lines = linesOf(segA());
    const third = decodeLine(lines[2] ?? "");
    if (!third.ok) throw new Error("setup");
    // b already holds a different op under the third line's identity.
    applyIncomingOp(b, {
      hlc: third.line.hlc,
      machineId: third.line.machine,
      groupId: "other",
      entity: third.line.entity,
      key: third.line.key,
      op: third.line.op,
      payload: third.payloadText,
    });
    const r = ingestSegment(b, peerOfA());
    expect(r.defects).toEqual([expect.objectContaining({ kind: "op-conflict", line: 3 })]);
    expect(r.truncatedAt).toBe(3);
    expect(r.watermark).toBe(2);
    expect(b.prepare("SELECT 1 FROM tasks WHERE local_id = 't1'").get()).toBeDefined();
  });

  it("re-appended block: identical is duplicate-op, a changed body is op-conflict", async () => {
    seed(a, "t1", "t2");
    await flushSegment(a, dir);
    const lines = linesOf(segA());
    writeFileSync(segA(), `${[...lines, lines[0]].join("\n")}\n`);
    const r = ingestSegment(b, peerOfA());
    expect(r.defects).toEqual([expect.objectContaining({ kind: "duplicate-op" })]);

    const c = openDb({ path: join(tempDir, "c.db") });
    try {
      const d = decodeLine(lines[0] ?? "");
      if (!d.ok) throw new Error("setup");
      const forged = encodeSegmentLine({
        hlc: d.line.hlc,
        machineId: d.line.machine,
        groupId: "forged",
        intent: d.line.intent,
        actor: d.line.actor,
        entity: d.line.entity,
        key: d.line.key,
        op: d.line.op,
        payload: d.payloadText,
        actionContext: null,
      });
      writeFileSync(segA(), `${[...lines, forged].join("\n")}\n`);
      const rc = ingestSegment(c, peerOfA());
      expect(rc.defects).toEqual([expect.objectContaining({ kind: "op-conflict" })]);
      expect(rc.watermark).toBe(lines.length);
    } finally {
      c.close();
    }
  });

  it("sync --from compares too: a conflict aborts the whole snapshot", () => {
    seed(a, "t1");
    const t1 = a.prepare("SELECT * FROM ops WHERE entity = 'task'").get() as Record<string, string>;
    applyIncomingOp(b, {
      hlc: String(t1.hlc),
      machineId: String(t1.machine_id),
      groupId: "other",
      entity: "task",
      key: String(t1.key),
      op: "put",
      payload: String(t1.payload),
    });
    expect(() => ingestFromDb(b, join(tempDir, "a.db"))).toThrow(OpConflictError);
  });
});

describe("typed records", () => {
  it("decision and landing round-trip a segment, idempotently", async () => {
    seed(a, "goal");
    const d = recordTyped(a, "decision_sets", "demo/goal", decisionBody("s1"));
    const l = recordTyped(a, "landing_receipts", "demo/goal", landingBody("ancestor"));
    await flushSegment(a, dir);
    const r = ingestSegment(b, peerOfA());
    expect(r.defects).toEqual([]);
    expect(b.prepare("SELECT goal_key, decision_id, hlc FROM decision_sets").all()).toEqual([
      { goal_key: "demo/goal", decision_id: d.id, hlc: d.hlc },
    ]);
    expect(b.prepare("SELECT unit_key, receipt_id, hlc FROM landing_receipts").all()).toEqual([
      { unit_key: "demo/goal", receipt_id: l.id, hlc: l.hlc },
    ]);
    expect(ctxOf(b, d.hlc)).toBe(actionContextJson(CTX as never));
    resetWatermark(b, peerOfA().watermarkKey ?? "");
    expect(ingestSegment(b, peerOfA()).defects).toEqual([]);
    expect(b.prepare("SELECT COUNT(*) AS n FROM decision_sets").get()).toEqual({ n: 1 });
  });

  it("an invalid typed op is refused; prose under the entity name is log-only", () => {
    const bad = peerOp({ entity: "decision", intent: "decision.record", key: "demo/g#nothex" });
    expect(() => applyOp(b, bad)).toThrow(TypedOpInvalidError);
    expect(() => applyOp(b, { ...bad, key: `demo/g#${HEX("c")}`, payload: "[1]" })).toThrow(
      TypedOpInvalidError,
    );
    expect(() => applyOp(b, { ...bad, key: `demo/g#${HEX("c")}`, op: "del" })).toThrow(
      TypedOpInvalidError,
    );
    const prose = peerOp({ entity: "decision", intent: "log", key: "x", payload: '"hi"' });
    expect(applyOp(b, prose).changed).toBe(false);
  });

  it("ingest validates the content id and the canonical body shape (M3's validator)", () => {
    seed(b, "goal");
    const typed = (entity: "decision" | "landing", body: Record<string, unknown>, id?: string) =>
      peerOp({
        entity,
        intent: `${entity}.record`,
        key: `demo/goal#${id ?? typedRecordId(entity, "demo/goal", body)}`,
        payload: JSON.stringify(body),
      });
    // A well-formed id that does not hash this body.
    expect(() => applyOp(b, typed("decision", decisionBody("s1"), HEX("e")))).toThrow(
      /does not match/,
    );
    expect(() => applyOp(b, typed("landing", landingBody("ancestor"), HEX("e")))).toThrow(
      TypedOpInvalidError,
    );
    // An id that hashes the body, but a body no writer produces.
    const blankRationale = { ...decisionBody("s1"), rationale: " " };
    expect(() => applyOp(b, typed("decision", blankRationale))).toThrow(TypedOpInvalidError);
    const unsorted = {
      ...decisionBody("s1"),
      candidates: ["task:demo/b", "task:demo/a"],
      dispositions: [
        { ref: "task:demo/b", verdict: "drop", reason: "" },
        { ref: "task:demo/a", verdict: "keep", reason: "" },
      ],
    };
    expect(() => applyOp(b, typed("decision", unsorted))).toThrow(/canonical/);
    const shortSha = { ...landingBody("ancestor"), landedSha: "abc" };
    expect(() => applyOp(b, typed("landing", shortSha))).toThrow(TypedOpInvalidError);
    expect(() => applyOp(b, typed("landing", { ...landingBody("attested"), extra: 1 }))).toThrow(
      TypedOpInvalidError,
    );
    // A scope no local write accepts (mu's name rules), even with a matching id.
    for (const scope of ["demo/a b", "demo/a,b", "Demo/goal", "mu-x/goal", "demo/a/b"]) {
      const body = decisionBody("s1");
      const op = peerOp({
        entity: "decision",
        intent: "decision.record",
        key: `${scope}#${typedRecordId("decision", scope, body)}`,
        payload: JSON.stringify(body),
      });
      expect(() => applyOp(b, op), scope).toThrow(TypedOpInvalidError);
    }
    expect(b.prepare("SELECT COUNT(*) AS n FROM decision_sets").get()).toEqual({ n: 0 });
    // The valid ones project.
    expect(applyOp(b, typed("decision", decisionBody("s1"))).changed).toBe(true);
    expect(applyOp(b, typed("landing", landingBody("attested"))).changed).toBe(true);
  });

  it("an invalid typed line halts ingest at that line", async () => {
    seed(a, "t1");
    await flushSegment(a, dir);
    const lines = linesOf(segA());
    const bad = encodeSegmentLine({
      hlc: "999999999999999.000000.zz",
      machineId: localMachineId(a),
      groupId: "g",
      intent: "decision.record",
      actor: null,
      entity: "decision",
      key: "demo/g#nothex",
      op: "put",
      payload: "{}",
      actionContext: null,
    });
    writeFileSync(segA(), `${[...lines, bad].join("\n")}\n`);
    const r = ingestSegment(b, peerOfA());
    expect(r.defects).toEqual([expect.objectContaining({ kind: "invalid-typed-op" })]);
    expect(r.watermark).toBe(lines.length);
  });

  it("prose under a typed entity name is never published", async () => {
    seed(a, "t1");
    a.prepare(
      `INSERT INTO ops (hlc, machine_id, group_id, actor, intent, entity, key, op, payload, created_at)
       VALUES (?, ?, 'g', NULL, NULL, 'decision', 'x', 'put', '"prose"', 'now')`,
    ).run(nextHlc(a), localMachineId(a));
    await flushSegment(a, dir);
    expect(linesOf(segA()).some((l) => l.includes('"entity":"decision"'))).toBe(false);
  });
});

describe("rebuild and drift over typed tables", () => {
  it("rebuild projects decision_sets / landing_receipts and copies action_context; drift is clean", () => {
    seed(a, "goal");
    const d = recordTyped(a, "decision_sets", "demo/goal", decisionBody("s1"));
    recordTyped(a, "landing_receipts", "demo/goal", landingBody("attested"));
    const out = join(tempDir, "rebuilt.db");
    const report = rebuildInto(a, { targetPath: out });
    expect(report.rebuiltRows).toMatchObject({ decision_sets: 1, landing_receipts: 1 });
    const r = openDb({ path: out });
    try {
      expect(ctxOf(r, d.hlc)).toBe(actionContextJson(CTX as never));
    } finally {
      r.close();
    }
    expect(checkDrift(a).clean).toBe(true);
    expect(checkCheapDriftInvariant(a).clean).toBe(true);
  });

  it("drift names a typed occurrence missing from live, and one the log cannot explain", () => {
    seed(a, "goal");
    recordTyped(a, "decision_sets", "demo/goal", decisionBody("s1"));
    withCaptureSuppressed(a, () => {
      a.prepare("DELETE FROM decision_sets").run();
      a.prepare(
        "INSERT INTO landing_receipts (unit_key, receipt_id, hlc, body_json) VALUES ('demo/goal', ?, 'h', '{}')",
      ).run(HEX("f"));
    });
    const deep = checkDrift(a);
    expect(deep.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "decision_sets", presence: "missing-in-live" }),
        expect.objectContaining({ table: "landing_receipts", presence: "missing-in-rebuild" }),
      ]),
    );
    expect(checkCheapDriftInvariant(a).unexplainedRows).toEqual([
      { table: "landing_receipts", key: `demo/goal#${HEX("f")}@h` },
    ]);
  });

  it("rebuild reports the lost action journal", () => {
    seed(a, "t1");
    a.prepare(
      `INSERT INTO action_receipts (action_id, verb, target_key, request_sha, action_context, state, created_at, updated_at)
       VALUES ('id1', 'task.note', 'demo/t1', 'sha', 'null', 'done', 'now', 'now')`,
    ).run();
    const report = rebuildInto(a, { targetPath: join(tempDir, "r.db") });
    expect(report.actionJournalLost).toBe(1);
    expect(report.machineLocalLost).toContainEqual({ table: "action_receipts", rows: 1 });
  });
});

describe("sources without ops.action_context (pre-upgrade, read-only)", () => {
  /** A copy of `src` whose ops table predates the column. */
  const legacyCopy = (path: string): void => {
    const raw = new Database(path);
    try {
      for (const { name } of raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
        .all() as { name: string }[])
        raw.exec(`DROP TRIGGER "${name}"`);
      raw.exec("ALTER TABLE ops DROP COLUMN action_context");
    } finally {
      raw.close();
    }
  };

  it("flush, rebuild and sync --from read it as legacy absence", async () => {
    seed(a, "t1");
    const path = join(tempDir, "a.db");
    a.close();
    legacyCopy(path);
    const ro = new Database(path, { readonly: true }) as unknown as Db;
    try {
      const flushed = await flushSegment(ro, dir);
      expect(flushed.appended).toBeGreaterThan(0);
      const report = rebuildInto(ro, { targetPath: join(tempDir, "r.db") });
      expect(report.rebuiltRows.tasks).toBe(1);
    } finally {
      ro.close();
    }
    const r = ingestFromDb(b, path);
    expect(r.read).toBeGreaterThan(0);
    expect(
      b.prepare("SELECT COUNT(*) AS n FROM ops WHERE action_context IS NOT NULL").get(),
    ).toEqual({ n: 0 });
  });
});
