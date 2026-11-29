// v2-log-verb — the ONE op → prose formatter (src/log-render.ts).
//
// mu once rendered log lines by prefix-matching free prose against
// EVENT_VERB_PREFIXES, and CLAIM_EVENT_PREFIX was bolted on because that
// matching kept breaking. The load-bearing property now is the opposite:
// rendering reads `intent` + `key` + named payload fields, and NEVER
// string-matches a payload to decide what an op is. These tests pin that.
//
// Exhaustiveness is enforced at COMPILE time (renderKnown's switch is its
// only exit path, so a missing KnownIntent is TS2366 — it caught a missing
// `task.delete` case while this was being written). The runtime test below
// is the belt to that suspenders: it walks KNOWN_INTENTS and asserts each
// produces real prose.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  KNOWN_INTENTS,
  opSubject,
  parseOpKey,
  type RenderableOp,
  renderOp,
  renderOpLine,
} from "../src/log-render.js";
import { closePayload, readCloseLanding } from "../src/worktree.js";

/** Minimal op row. Defaults are a task op so cases stay terse. */
function op(over: Partial<RenderableOp> = {}): RenderableOp {
  return {
    intent: "task.add",
    kind: "task",
    key: "demo/t1",
    payload: "{}",
    source: "system",
    op: "put",
    ...over,
  };
}

describe("parseOpKey", () => {
  it("splits the natural key into its parts", () => {
    expect(parseOpKey("demo")).toEqual({ workstream: "demo" });
    expect(parseOpKey("demo/t1")).toEqual({ workstream: "demo", local: "t1" });
    expect(parseOpKey("demo/t1#3")).toEqual({ workstream: "demo", local: "t1", note: "3" });
    expect(parseOpKey("demo/a->demo/b")).toEqual({ workstream: "demo", local: "a", to: "b" });
  });

  it("is total on empty / null keys", () => {
    expect(parseOpKey(null)).toEqual({});
    expect(parseOpKey("")).toEqual({});
  });

  it("keeps ids containing dashes intact (edge split is on '->')", () => {
    expect(parseOpKey("demo/my-task")).toEqual({ workstream: "demo", local: "my-task" });
  });
});

describe("renderOp covers every known intent", () => {
  // The runtime half of exhaustiveness. A new intent added to the verb
  // table but left unhandled would fail to compile; this catches an
  // intent that compiles but renders as nothing useful.
  it("every KNOWN_INTENT yields a non-empty verb and no raw JSON", () => {
    for (const intent of KNOWN_INTENTS) {
      const r = renderOp(op({ intent, payload: '{"status":"OPEN","impact":5}' }));
      expect(r, `${intent} must render`).not.toBeNull();
      if (r === null) continue;
      expect(r.verb.length, `${intent} needs a verb`).toBeGreaterThan(0);
      // The verb reads as a command, not as a dotted identifier.
      expect(r.verb).not.toContain(".");
      expect(`${r.verb} ${r.subject} ${r.detail}`).not.toContain("{");
    }
  });

  it("KNOWN_INTENTS covers both capture and local intents", () => {
    expect(KNOWN_INTENTS).toContain("task.close");
    expect(KNOWN_INTENTS).toContain("workstream.teardown");
    // The pre-1.2.0 spelling is cut: it renders through the unknown-intent path.
    expect(KNOWN_INTENTS).not.toContain("workstream.destroy");
    expect(KNOWN_INTENTS).toContain("agent.spawn");
    expect(KNOWN_INTENTS).toContain("agent.stall");
  });
});

describe("renderOp prose", () => {
  it("task.add names the title, impact and effort", () => {
    const r = renderOp(
      op({
        intent: "task.add",
        payload: '{"local_id":"t1","title":"Build auth","impact":80,"effort_days":3}',
      }),
    );
    expect(r?.verb).toBe("task add");
    expect(r?.subject).toBe("t1");
    expect(r?.detail).toBe('"Build auth" impact=80 effort=3');
  });

  it("task.update names only the fields that changed, ignoring bookkeeping", () => {
    const r = renderOp(
      op({ intent: "task.update", payload: '{"impact":90,"updated_at":"2026-01-01T00:00:00Z"}' }),
    );
    expect(r?.detail).toBe("impact=90");
  });

  it("task.close reads as a status transition", () => {
    const r = renderOp(op({ intent: "task.close", payload: '{"status":"CLOSED"}' }));
    expect(renderOpLine(op({ intent: "task.close", payload: '{"status":"CLOSED"}' }))).toBe(
      "task close t1 → CLOSED",
    );
    expect(r?.detail).toBe("→ CLOSED");
  });

  it("task.close shows a non-default substate; the default stays bare", () => {
    const wontfix = renderOp(
      op({ intent: "task.close", payload: '{"status":"CLOSED","substate":"wontfix"}' }),
    );
    expect(wontfix?.detail).toBe("→ CLOSED/wontfix");
    const done = renderOp(
      op({ intent: "task.close", payload: '{"status":"CLOSED","substate":"done"}' }),
    );
    expect(done?.detail).toBe("→ CLOSED");
  });

  it("task.park / task.unpark read as substate transitions", () => {
    expect(renderOpLine(op({ intent: "task.park", payload: '{"substate":"parked"}' }))).toBe(
      "task park t1 → OPEN/parked",
    );
    expect(renderOpLine(op({ intent: "task.unpark", payload: '{"substate":"todo"}' }))).toBe(
      "task unpark t1 → OPEN",
    );
    expect(renderOpLine(op({ intent: "task.accept", payload: '{"substate":"todo"}' }))).toBe(
      "task accept t1 → OPEN",
    );
  });

  it("every intent literal written under src/ is a KNOWN_INTENT", () => {
    // A new withOpContext/emitEvent intent missing from VERBS falls back
    // to the unknown-intent renderer (raw field names); catch it here.
    const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src");
    const written = new Set<string>();
    for (const file of readdirSync(srcDir, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts")) continue;
      const text = readFileSync(join(srcDir, file), "utf8");
      for (const m of text.matchAll(/intent: "((?:task|workstream|agent)\.[a-z-]+)"/g)) {
        if (m[1] !== undefined) written.add(m[1]);
      }
    }
    expect(written.size).toBeGreaterThan(5);
    const unknown = [...written].filter(
      (i) => !(KNOWN_INTENTS as readonly string[]).includes(i) && !i.startsWith("task.set-"),
    );
    expect(unknown).toEqual([]);
  });

  it("task.claim attributes via ops.actor, since the payload cannot on --self", () => {
    // The --self path leaves owner_id NULL by design, so the payload has
    // no owner to name; ops.actor is the only record.
    const r = renderOp(
      op({ intent: "task.claim", source: "deploy-bot", payload: '{"status":"IN_PROGRESS"}' }),
    );
    expect(r?.detail).toContain("by deploy-bot");
    expect(r?.detail).toContain("→ IN_PROGRESS");
  });

  it("task.note shows the note number, a one-line excerpt, and the author", () => {
    const r = renderOp(
      op({
        intent: "task.note",
        key: "demo/t1#2",
        payload: '{"author":"worker-1","content":"line one\\nline two"}',
      }),
    );
    expect(r?.detail).toBe("#2 line one line two by worker-1");
  });

  it("collapses a note body to one line and never shortens it (the output boundary counts the cut)", () => {
    const long = `${"x".repeat(200)}\n\nsecond paragraph`;
    const r = renderOp(
      op({ intent: "task.note", payload: JSON.stringify({ author: "a", content: long }) }),
    );
    expect(r?.detail).not.toContain("\n");
    expect(r?.detail).not.toContain("…");
    expect(r?.detail).toContain("second paragraph");
  });

  it("edge intents read directionally from the key pair", () => {
    const blocked = renderOp(op({ intent: "task.block", key: "demo/a->demo/b" }));
    expect(blocked?.detail).toBe("blocks b");
    const un = renderOp(op({ intent: "task.unblock", key: "demo/a->demo/b" }));
    expect(un?.detail).toBe("no longer blocks b");
  });

  it("a bare status set (task.set-*) renders without needing its own verb entry", () => {
    const r = renderOp(op({ intent: "task.set-in_progress" }));
    expect(r?.verb).toBe("task status");
    expect(r?.detail).toBe("→ IN_PROGRESS");
  });

  it("local intents reuse their prose payload without repeating the verb", () => {
    const r = renderOp(
      op({
        intent: "agent.spawn",
        kind: "agent",
        key: "demo",
        payload: "agent spawn worker-1 (cli=pi, role=full-access, pane=%3)",
      }),
    );
    expect(r?.verb).toBe("agent spawn");
    expect(r?.subject).toBe("worker-1");
    // The verb must not appear twice in the rendered line.
    expect(
      renderOpLine(
        op({
          intent: "agent.spawn",
          kind: "agent",
          key: "demo",
          payload: "agent spawn worker-1 (cli=pi)",
        }),
      ).match(/agent spawn/g),
    ).toHaveLength(1);
  });

  it("a tombstone edge says so rather than claiming a touch", () => {
    const r = renderOp(op({ intent: "task.unblock", op: "del", key: "demo/t1" }));
    expect(r?.detail).toBe("(edge removed)");
  });
});

describe("renderOp is never fooled by payload text", () => {
  // The anti-regression for that whole failure mode. A payload that LOOKS
  // like another verb must not be classified as one — the intent decides.
  it("payload prose cannot override the intent", () => {
    const r = renderOp(
      op({ intent: "task.close", payload: '{"status":"CLOSED","title":"task delete everything"}' }),
    );
    expect(r?.verb).toBe("task close");
  });

  it("an intentless row renders null so callers show it verbatim", () => {
    // `mu log write` / a --kind ledger. Inventing a verb would be wrong.
    expect(renderOp(op({ intent: null, payload: "pr=1234 ci=red" }))).toBeNull();
    expect(renderOpLine(op({ intent: null, payload: "pr=1234 ci=red" }))).toBe("pr=1234 ci=red");
    // Whole, not clipped to 120: the output boundary caps and counts.
    const long = "p".repeat(500);
    expect(renderOpLine(op({ intent: null, payload: long }))).toBe(long);
  });

  it("a non-JSON payload on a real intent degrades instead of throwing", () => {
    const r = renderOp(op({ intent: "task.update", payload: "not json at all" }));
    expect(r).not.toBeNull();
    expect(r?.verb).toBe("task update");
  });

  it("an UNKNOWN intent from a newer mu still renders legibly, as the op row says it", () => {
    // Ingested from a peer's segment. Must not vanish and must not throw:
    // a rendering gap may never block sync.
    const r = renderOp(
      op({
        intent: "task.futureverb",
        key: "demo/t9",
        payload: '{"shiny":1,"updated_at":"x"}',
      }),
    );
    expect(r).toEqual({
      verb: "op put",
      subject: "demo/t9",
      detail: "intent=task.futureverb kind=task patch=shiny",
    });
  });

  it("an unknown intent never implies the op it did not do (put is not a delete)", () => {
    for (const intent of ["workstream.delete", "task.delete-all", "workstream.destroy"]) {
      const put = renderOpLine(op({ intent, kind: "workstream", key: "demo", op: "put" }));
      expect(put).toContain("op put");
      expect(put).not.toMatch(/^(workstream|task) (delete|destroy)/);
      expect(put).toContain(`intent=${intent}`);
    }
    const del = renderOp(op({ intent: "migrate.v8", key: "demo", op: "del", payload: "{}" }));
    expect(del?.verb).toBe("op del");
    expect(del?.detail).toBe("intent=migrate.v8 kind=task");
  });

  it("an unknown intent keeps its prose payload and withholds a JSON one", () => {
    const prose = renderOp(op({ intent: "migrate.archive", payload: "moved  3\nrows" }));
    expect(prose?.detail).toBe("intent=migrate.archive kind=task : moved 3 rows");
    const json = renderOp(op({ intent: "migrate.archive", payload: '{"secret":"v"}' }));
    expect(json?.detail).not.toContain("{");
    expect(json?.detail).not.toContain('"v"');
  });

  it("close.apply (written by the settled-run close) is a known intent", () => {
    expect(KNOWN_INTENTS).toContain("close.apply");
    expect(renderOpLine(op({ intent: "close.apply", payload: '{"status":"CLOSED"}' }))).toBe(
      "close apply t1 → CLOSED",
    );
  });
});

describe("opSubject resolves the show-command target from structure", () => {
  it("task ops resolve to the task id from the key", () => {
    expect(opSubject(op({ intent: "task.close", key: "demo/t1" }))).toEqual({
      kind: "task",
      id: "t1",
    });
    // Note keys carry a #n suffix that must not leak into the id.
    expect(opSubject(op({ intent: "task.note", key: "demo/t1#4" }))).toEqual({
      kind: "task",
      id: "t1",
    });
  });

  it("agent ops resolve to the agent name", () => {
    expect(
      opSubject(
        op({
          intent: "agent.spawn",
          kind: "agent",
          key: "demo",
          payload: "agent spawn worker-7 (cli=pi)",
        }),
      ),
    ).toEqual({ kind: "agent", id: "worker-7" });
  });

  it("keeps dashed task ids intact (the old logRowSubject truncated them)", () => {
    // The retired logRowSubject split on /[#>-]/, so a task named
    // 'my-task' yanked `mu task show my`. Splitting on the KEY structure
    // instead of a character class fixes it.
    expect(opSubject(op({ intent: "task.close", key: "demo/my-task" }))).toEqual({
      kind: "task",
      id: "my-task",
    });
  });

  it("intentless prose has no subject", () => {
    expect(opSubject(op({ intent: null, payload: "just a note" }))).toBeNull();
  });
});

describe("agent.close with a landing (fsj U2)", () => {
  const landing = {
    repoRoot: "/r",
    targetRef: "refs/heads/main",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    preservedRef: "mu/demo/w1-bbbbbbbbbbbb",
  };
  const close = (payload: string) =>
    op({ intent: "agent.close", kind: "agent", key: "demo", payload });

  it("renders the prose in `text`, never the JSON, and the landing reads back", () => {
    const row = close(
      closePayload("agent close w1 (pane=%1, worktree kept-branch)", "w1", landing),
    );
    expect(renderOpLine(row)).toBe("agent close w1 (pane=%1, worktree kept-branch)");
    expect(readCloseLanding(row)).toEqual(landing);
  });

  it("a close with no local tree, or a prose payload from before, has no landing", () => {
    expect(
      readCloseLanding(close(closePayload("agent close p1 (pane=%2)", "p1", undefined))),
    ).toBeNull();
    expect(readCloseLanding(close("agent close p1 (pane=%2)"))).toBeNull();
    expect(readCloseLanding(op({ payload: closePayload("x", "x", landing) }))).toBeNull();
  });
});

describe("delegate admission and typed-record intents (sync v3 M1)", () => {
  const D = "a".repeat(64);

  it("knows the four delegate steps and both typed records", () => {
    for (const i of [
      "delegate.queued",
      "delegate.starting",
      "delegate.running",
      "delegate.refused",
      "decision.record",
      "landing.record",
    ]) {
      expect(KNOWN_INTENTS).toContain(i);
    }
  });

  it("a delegate-state op reads as the call's transition", () => {
    const row = op({
      intent: "delegate.running",
      kind: "delegate-state",
      key: "scratch/d-1",
      payload: '{"call_id":"pi:s1:c1","from":"starting","to":"running"}',
    });
    expect(renderOp(row)).toEqual({
      verb: "delegate running",
      subject: "d-1",
      detail: "starting → running (call pi:s1:c1)",
    });
  });

  it("the task op a delegate step writes reads as a status pair", () => {
    const row = op({
      intent: "delegate.refused",
      kind: "task",
      key: "scratch/d-1",
      payload: '{"substate":"parked"}',
    });
    expect(renderOpLine(row)).toBe("delegate refused d-1 → OPEN/parked");
    expect(renderOpLine(op({ intent: "delegate.queued", kind: "task", key: "scratch/d-1" }))).toBe(
      "delegate queued d-1",
    );
  });

  it("decision.record names the set, the short id, the roster and verdict counts", () => {
    const row = op({
      intent: "decision.record",
      kind: "decision",
      key: `demo/goal#${D}`,
      source: "mural",
      payload: JSON.stringify({
        setId: "s1",
        parents: [],
        candidates: ["task:demo/a", "task:demo/b", "task:demo/c"],
        dispositions: [
          { ref: "task:demo/a", verdict: "keep", reason: "" },
          { ref: "task:demo/b", verdict: "drop", reason: "x" },
          { ref: "task:demo/c", verdict: "drop", reason: "y" },
        ],
        evidence: [],
        rationale: "a wins",
        author: "orchestrator",
        legacyNote: null,
      }),
    });
    expect(renderOp(row)).toEqual({
      verb: "decision record",
      subject: "goal",
      detail: `set s1 ${D.slice(0, 12)} 3 candidates (keep 1, drop 2) by orchestrator`,
    });
  });

  it("landing.record names the landed commit, the branch and the mode", () => {
    const row = op({
      intent: "landing.record",
      kind: "landing",
      key: `demo/unit#${D}`,
      payload: JSON.stringify({
        completion: "000000000000001.000000.m",
        targetRef: "refs/heads/main",
        targetSha: "1".repeat(40),
        baseSha: null,
        sourceSha: "2".repeat(40),
        landedSha: "3".repeat(40),
        mode: "attested",
        author: "mural",
        legacyNote: null,
      }),
    });
    expect(renderOpLine(row)).toBe(
      `landing record unit ${"3".repeat(12)} → main (attested) by mural`,
    );
  });

  it("a malformed typed payload still renders without raw JSON", () => {
    for (const intent of ["decision.record", "landing.record"]) {
      const line = renderOpLine(op({ intent, kind: intent.split(".")[0], payload: "[1,{}]" }));
      expect(line).not.toContain("{");
      expect(line.length).toBeGreaterThan(0);
    }
  });
});
