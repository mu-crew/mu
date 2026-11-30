// mu — the `hooks` channel's remote path: a hook harness worker on a host (spec Unit 5 / D11).
//
// Live pane state (working / blocked / idle / done / error) travels from the remote harness
// through the ssh stream as OSC 7501 into the local multiplexer pane. Turn facts absent from
// OSC (session_id, settled-turn count, last assistant text) are written on the remote host by
// `mu hook stop` / `mu hook record` into the host's `hook_turns` table under `MU_REMOTE_KEY`,
// fetched in one exec via `mu hook turn <key> --json`, and synced into the local DB's
// `hook_turns` table for the local ssh pane so every hooks consumer reads one unified state.

import type { Db } from "../db.js";
import { syncTurnRecord, type TurnRecord } from "../hook-record.js";
import { hostExec } from "../host-exec.js";
import { vtmuxPaneProgram } from "../jobs/view.js";
import { activeMux } from "../mux/detect.js";
import { shellQuote } from "../shell-quote.js";
import type { RemoteReader, RemoteReadResult, RemoteSnapshot } from "./types.js";

/** The worker a reader serves: its row's identity and pane, plus its host and remote key. */
export interface RemoteHooksAgent {
  name: string;
  workstreamName: string;
  paneId: string;
  /** The server the pane lives on (tmux); fences the local pane read. */
  paneIdentity?: string | null;
  /** The harness the worker runs. */
  harness: string;
  host: string;
  key: string;
}

const DEFAULT_REMOTE_READ_S = 15;

interface CachedRead {
  at: number;
  seq: number;
  result: RemoteReadResult;
}

let cacheSeq = 0;
const cache = new Map<string, CachedRead>();

/** Clear the per-agent remote read cache (tests). */
export function resetRemoteHooksCacheForTests(): void {
  cache.clear();
}

function isTurnRecord(v: unknown): v is TurnRecord {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.sessionId === "string" &&
    typeof r.turns === "number" &&
    (r.lastText === null || typeof r.lastText === "string") &&
    (r.lastTextTurn === null || typeof r.lastTextTurn === "number") &&
    typeof r.updatedAt === "number" &&
    (r.generationId === null || typeof r.generationId === "string") &&
    (r.pendingText === null || typeof r.pendingText === "string")
  );
}

async function localActivity(agent: RemoteHooksAgent): Promise<"running" | "stopped" | null> {
  try {
    const mux = await activeMux();
    const program = await vtmuxPaneProgram(mux, agent.paneId, agent.paneIdentity ?? null);
    if (program === undefined) return null;
    if (
      program.state === "working" ||
      (program.state === "blocked" && program.kind === "permission")
    ) {
      return "running";
    }
    return "stopped";
  } catch {
    return null;
  }
}

function snapshotOf(
  agent: RemoteHooksAgent,
  turn: TurnRecord | undefined,
  paneActivity: "running" | "stopped" | null,
): RemoteSnapshot {
  const runs = turn?.turns ?? null;
  const activity = paneActivity ?? (turn !== undefined && turn.turns > 0 ? "stopped" : null);
  return {
    state: activity === "running" ? "working" : activity === "stopped" ? "idle" : null,
    harness: agent.harness,
    sessionId: turn?.sessionId ?? null,
    runCount: runs,
    activity,
    lastText: turn?.lastText ?? null,
    lastTextRun: turn?.lastTextTurn ?? null,
    confirmed: true,
    claimed: turn !== undefined,
    attention: [],
    blocked: null,
    error: null,
    textTied: turn !== undefined && turn.lastText !== null && turn.lastTextTurn === turn.turns,
    events: turn === undefined ? 0 : 1,
    harnessEvents: turn === undefined ? 0 : 1,
  };
}

/**
 * Sync the remote worker's `hook_turns` row from its host via `mu hook turn <key> --json`
 * into the local DB under the local ssh pane's key. Never throws.
 */
export async function readRemoteHooks(
  db: Db,
  agent: RemoteHooksAgent,
  opts: { maxAgeMs?: number; budgetMs?: number } = {},
): Promise<RemoteReadResult> {
  const cacheKey = `${agent.host}\0${agent.key}\0${agent.paneId}\0${agent.paneIdentity ?? ""}`;
  const maxAge = opts.maxAgeMs ?? 0;
  if (maxAge > 0) {
    const hit = cache.get(cacheKey);
    if (hit?.result.ok && Date.now() - hit.at < maxAge) {
      return hit.result;
    }
  }
  const startedAt = Date.now();
  cacheSeq += 1;
  const seq = cacheSeq;
  const timeoutS =
    opts.budgetMs !== undefined && opts.budgetMs > 0
      ? Math.max(1, Math.ceil(opts.budgetMs / 1000))
      : DEFAULT_REMOTE_READ_S;
  const script = `mu hook turn ${shellQuote(agent.key)} --json`;
  let res: Awaited<ReturnType<typeof hostExec>>;
  try {
    res = await hostExec(db, agent.host, { script, timeoutS });
  } catch (e) {
    return {
      ok: false,
      reason: `host ${agent.host}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (res.exit !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.exit ?? "timeout"}`;
    return {
      ok: false,
      reason: `host ${agent.host}: mu hook turn failed (${detail})`,
    };
  }
  // A login shell may print rc noise before/after the JSON line: scan from the end for mu's
  // `emitJson` envelope (`{"ok":true,"data":{"found":...}}`), ignoring bare scalar noise like "0".
  const lines = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  let doc: { found?: unknown; turn?: unknown } | undefined;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i] as string) as unknown;
      if (typeof parsed !== "object" || parsed === null) continue;
      const env = parsed as { ok?: unknown; data?: unknown };
      if (env.ok === true && typeof env.data === "object" && env.data !== null) {
        doc = env.data as { found?: unknown; turn?: unknown };
        break;
      }
    } catch {
      /* keep scanning */
    }
  }
  if (doc === undefined) {
    return {
      ok: false,
      reason: `host ${agent.host}: mu hook turn returned unreadable output`,
    };
  }
  const storeCache = (result: RemoteReadResult): void => {
    const prev = cache.get(cacheKey);
    if (prev === undefined || seq > prev.seq) cache.set(cacheKey, { at: startedAt, seq, result });
  };
  if (doc.found === true) {
    if (!isTurnRecord(doc.turn)) {
      return {
        ok: false,
        reason: `host ${agent.host}: mu hook turn returned an invalid turn record`,
      };
    }
    try {
      syncTurnRecord(db, { paneId: agent.paneId, identity: agent.paneIdentity ?? null }, doc.turn);
    } catch (e) {
      return {
        ok: false,
        reason: `could not sync remote turn record: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    const act = await localActivity(agent);
    const ok: RemoteReadResult = { ok: true, snapshot: snapshotOf(agent, doc.turn, act) };
    storeCache(ok);
    return ok;
  }
  if (doc.found === false) {
    const act = await localActivity(agent);
    const ok: RemoteReadResult = { ok: true, snapshot: snapshotOf(agent, undefined, act) };
    storeCache(ok);
    return ok;
  }
  return {
    ok: false,
    reason: `host ${agent.host}: mu hook turn returned unexpected JSON`,
  };
}

/** The reader `channelTarget` attaches to a remote `hooks` row. */
export function remoteReader(db: Db, agent: RemoteHooksAgent): RemoteReader {
  return {
    host: agent.host,
    key: agent.key,
    read: (opts = {}) =>
      readRemoteHooks(db, agent, {
        ...(opts.maxAgeMs !== undefined ? { maxAgeMs: opts.maxAgeMs } : {}),
        ...(opts.budgetMs !== undefined ? { budgetMs: opts.budgetMs } : {}),
      }),
  };
}
