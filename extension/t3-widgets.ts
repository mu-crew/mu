/**
 * T3 Code Pi widget contracts (`t3-subagents` and `t3-todo`).
 *
 * Strictly additive and gated to Pi RPC mode (`ctx.mode === "rpc"`, or
 * `--mode rpc` in `process.argv` on older Pi without `ctx.mode`). In TUI,
 * tmux, Rex, or plain shell sessions, no `t3-*` widgets are emitted.
 */
import { randomBytes } from "node:crypto";
import { workstreamNameProblem } from "../src/workstream-scope.js";
import { type MuRunner, parseOkEnvelope } from "./mu-run.js";

export const T3_SUBAGENTS_WIDGET_KEY = "t3-subagents";
export const T3_SUBAGENTS_PREFIX = "T3_SUBAGENTS_JSON:";
export const T3_TODO_WIDGET_KEY = "t3-todo";
export const T3_TODO_PREFIX = "T3_TODO_JSON:";

const MAX_PROMPT_CHARS = 500;
const MAX_PROGRESS_CHARS = 200;
const MAX_RESULT_CHARS = 10_000;
const WORKER_IDLE_POLL_MS = 3_000;

/**
 * Exact state vocabulary accepted by T3 Code's `piAsyncSubagentStatus`
 * (`packages/provider-pi/src/server/adapter.ts`). Any other string maps to
 * `undefined` and is silently dropped by the adapter.
 */
export type T3SubagentState =
  | "queued"
  | "running"
  | "paused"
  | "complete"
  | "partial"
  | "failed"
  | "rejected"
  | "stopped";

export interface T3SubagentChild {
  id: string;
  agent: string;
  state: T3SubagentState;
  model?: string;
  prompt?: string;
  sessionFile?: string;
  progress?: string;
  result?: string;
}

export interface T3SubagentRun {
  id: string;
  state: T3SubagentState;
  children: T3SubagentChild[];
}

export interface T3SubagentsPayload {
  runs: T3SubagentRun[];
}

export type T3TodoStepStatus = "pending" | "running" | "in_progress" | "completed";

export interface T3TodoStep {
  id?: string;
  text: string;
  status: T3TodoStepStatus;
}

export interface T3TodoPayload {
  id?: string;
  explanation?: string;
  steps: T3TodoStep[];
}

export interface T3WidgetUi {
  setWidget?(key: string, lines: string[] | undefined): void;
}

export interface T3WidgetCtx {
  mode?: string;
  ui?: T3WidgetUi;
}

/** Whether `argv` launches Pi in RPC mode (`--mode rpc` or `--mode=rpc`). */
export function isRpcArgv(argv: readonly string[] = process.argv): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode=rpc") return true;
    if (arg === "--mode" && argv[i + 1] === "rpc") return true;
  }
  return false;
}

/**
 * True only when Pi is running in RPC mode (e.g. under T3 Code).
 * Trusts `ctx.mode` when present; falls back to `process.argv` on older Pi.
 */
export function isRpcMode(
  ctx: { mode?: string } | undefined,
  argv: readonly string[] = process.argv,
): boolean {
  if (ctx?.mode !== undefined) return ctx.mode === "rpc";
  return isRpcArgv(argv);
}

/** Bind `ctx.ui.setWidget` only when running in Pi RPC mode. */
export function bindRpcWidget(
  ctx: T3WidgetCtx | undefined,
  argv: readonly string[] = process.argv,
): ((key: string, lines: string[] | undefined) => void) | undefined {
  if (!isRpcMode(ctx, argv)) return undefined;
  if (typeof ctx?.ui?.setWidget !== "function") return undefined;
  return ctx.ui.setWidget.bind(ctx.ui);
}

export function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 1) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

export function isT3SubagentActive(state: T3SubagentState): boolean {
  return state === "queued" || state === "running" || state === "paused";
}

export function mapDelegateOutcomeToT3State(outcome: string | undefined): T3SubagentState {
  if (outcome === "done") return "complete";
  if (outcome === "cancelled") return "stopped";
  return "failed";
}

/**
 * Map mu's `RuntimeState` (`busy | needs_input | needs_permission | unknown`)
 * to a T3 subagent state.
 * - `busy` → `"running"` (active, keeps T3 session alive)
 * - `needs_permission` → `"paused"` (waiting on dialog/approval)
 * - `needs_input` / `unknown` → `"complete"` (idle; releases T3 keep-alive)
 */
export function mapWorkerStateToT3State(state: string | undefined): T3SubagentState {
  if (state === "busy") return "running";
  if (state === "needs_permission") return "paused";
  return "complete";
}

export function deriveT3RunState(children: readonly T3SubagentChild[]): T3SubagentState {
  if (children.some((c) => c.state === "running")) return "running";
  if (children.some((c) => c.state === "queued")) return "queued";
  if (children.some((c) => c.state === "paused")) return "paused";
  if (children.length > 0 && children.every((c) => c.state === "stopped")) return "stopped";
  if (children.some((c) => c.state === "failed" || c.state === "rejected")) return "failed";
  return "complete";
}

export function sanitizeT3Child(child: T3SubagentChild): T3SubagentChild {
  return {
    id: child.id,
    agent: child.agent,
    state: child.state,
    ...(child.model ? { model: child.model } : {}),
    ...(child.prompt ? { prompt: truncateText(child.prompt, MAX_PROMPT_CHARS) } : {}),
    ...(child.sessionFile ? { sessionFile: child.sessionFile } : {}),
    ...(child.progress ? { progress: truncateText(child.progress, MAX_PROGRESS_CHARS) } : {}),
    ...(child.result ? { result: truncateText(child.result, MAX_RESULT_CHARS) } : {}),
  };
}

export function serializeT3Subagents(payload: T3SubagentsPayload): string {
  return `${T3_SUBAGENTS_PREFIX}${JSON.stringify(payload)}`;
}

export function serializeT3Todo(payload: T3TodoPayload): string {
  return `${T3_TODO_PREFIX}${JSON.stringify(payload)}`;
}

/**
 * Shared publisher for the `t3-subagents` widget so both `mu_delegate`
 * subagents and `mu` workstream workers merge cleanly into one widget.
 */
export interface T3SubagentsHub {
  bind(ctx: T3WidgetCtx | undefined): void;
  setSourceRuns(source: string, runs: readonly T3SubagentRun[]): void;
  /** Force re-emission of the current snapshot (e.g. on `agent_start` for runs emitted while idle). */
  flush(): void;
  /** Names of agents currently tracked by another source (used to avoid duplicate delegate/worker cards). */
  sourceAgentNames(source: string): ReadonlySet<string>;
  clear(): void;
}

export function createT3SubagentsHub(argv: readonly string[] = process.argv): T3SubagentsHub {
  const sources = new Map<string, readonly T3SubagentRun[]>();
  let uiSetWidget: ((key: string, lines: string[] | undefined) => void) | undefined;
  let lastLine: string | undefined;

  const emit = (force = false) => {
    if (!uiSetWidget) return;
    const runs: T3SubagentRun[] = [];
    for (const list of sources.values()) runs.push(...list);
    if (runs.length === 0) {
      if (lastLine !== undefined) {
        lastLine = undefined;
        try {
          uiSetWidget(T3_SUBAGENTS_WIDGET_KEY, undefined);
        } catch {
          // a UI fault must not cost a delegate or worker its answer
        }
      }
      return;
    }
    const line = serializeT3Subagents({ runs });
    if (!force && line === lastLine) return;
    lastLine = line;
    try {
      uiSetWidget(T3_SUBAGENTS_WIDGET_KEY, [line]);
    } catch {
      // a UI fault must not cost a delegate or worker its answer
    }
  };

  return {
    bind(ctx) {
      const fn = bindRpcWidget(ctx, argv);
      if (fn) uiSetWidget = fn;
    },
    setSourceRuns(source, runs) {
      if (runs.length === 0) sources.delete(source);
      else sources.set(source, runs);
      emit(false);
    },
    flush() {
      if (sources.size > 0) emit(true);
    },
    sourceAgentNames(source) {
      const names = new Set<string>();
      for (const run of sources.get(source) ?? []) {
        for (const c of run.children) names.add(c.agent);
      }
      return names;
    },
    clear() {
      sources.clear();
      emit(false);
    },
  };
}

export function mapTaskStatusToTodoStatus(status: string | undefined): T3TodoStepStatus {
  const s = status?.toLowerCase();
  if (s === "closed" || s === "done") return "completed";
  if (s === "in_progress" || s === "claimed" || s === "running") return "running";
  return "pending";
}

function validNonScratchWorkstream(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed === "scratch") return undefined;
  if (workstreamNameProblem(trimmed) !== undefined) return undefined;
  return trimmed;
}

const MU_SEGMENT_RE = /^\s*(?:[A-Z_][A-Z0-9_]*=\S+\s+)*mu(?:\s|$)/;

/** Split a shell command into individual pipeline / list segments. */
function shellSegments(command: string): string[] {
  return command.split(/&&|\|\||[;|\n]/);
}

/** Whether any segment of a shell command invokes `mu`. */
export function isMuBashCommand(command: string): boolean {
  return shellSegments(command).some((seg) => MU_SEGMENT_RE.test(seg));
}

/**
 * Extract the last non-`scratch` workstream explicitly targeted by a `mu`
 * invocation inside a `bash` command. Only inspects segments that actually
 * invoke `mu`, so piped commands like `mu task list -w feat | grep -w TODO`
 * never misread `grep -w TODO` as a workstream.
 */
export function extractWorkstreamFromBash(command: string): string | undefined {
  const patterns = [
    /\bMU_WORKSTREAM=([A-Za-z0-9][A-Za-z0-9._-]*)/g,
    /(?:^|\s)(?:-w|--workstream)(?:\s+|=)([A-Za-z0-9][A-Za-z0-9._-]*)/g,
    /\bmu\s+(?:workstream|ws)\s+(?:create|init|use|show|status)\s+([A-Za-z0-9][A-Za-z0-9._-]*)/g,
  ];
  let result: string | undefined;
  for (const seg of shellSegments(command)) {
    if (!MU_SEGMENT_RE.test(seg)) continue;
    let found: { index: number; ws: string } | undefined;
    for (const re of patterns) {
      for (const m of seg.matchAll(re)) {
        const ws = validNonScratchWorkstream(m[1]);
        if (ws && (found === undefined || (m.index ?? 0) >= found.index)) {
          found = { index: m.index ?? 0, ws };
        }
      }
    }
    if (found) result = found.ws;
  }
  return result;
}

/**
 * Extract a non-`scratch` workstream touched by a Pi tool call (`bash` or
 * `mu_delegate`). Returns `undefined` when no non-`scratch` workstream is named.
 */
export function extractTouchedWorkstream(
  toolName: string | undefined,
  args: unknown,
): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const a = args as Record<string, unknown>;
  if (toolName === "bash") {
    return typeof a.command === "string" ? extractWorkstreamFromBash(a.command) : undefined;
  }
  if (toolName === "mu_delegate") {
    const direct =
      typeof a.workstream === "string" ? validNonScratchWorkstream(a.workstream) : undefined;
    if (direct) return direct;
    if (typeof a.record === "object" && a.record !== null) {
      const rec = a.record as Record<string, unknown>;
      const recWs =
        typeof rec.workstream === "string" ? validNonScratchWorkstream(rec.workstream) : undefined;
      if (recWs) return recWs;
      if (typeof rec.task === "string" && rec.task.includes("/")) {
        return validNonScratchWorkstream(rec.task.slice(0, rec.task.indexOf("/")));
      }
    }
  }
  return undefined;
}

function textFromToolResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (typeof result !== "object" || result === null) return "";
  const r = result as { content?: unknown; output?: unknown };
  if (typeof r.output === "string") return r.output;
  if (Array.isArray(r.content)) {
    return r.content
      .map((part) => {
        if (typeof part === "object" && part !== null) {
          const p = part as { type?: unknown; text?: unknown };
          if (p.type === "text" && typeof p.text === "string") return p.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function parseEnvelopeCandidates(raw: string): Record<string, unknown>[] {
  const whole = parseOkEnvelope(raw);
  if (whole) return [whole];
  // Bash output often has trailing lines (e.g. `muzzle: ...` or `&& echo`).
  const out: Record<string, unknown>[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    const parsed = parseOkEnvelope(trimmed);
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * Extract `<workstream>/<agent>` → `sessionFile` mappings from the JSON output
 * of `mu agent spawn --send --json`, `mu agent wait --json`, or `mu wait --json`.
 */
export function extractWorkerSessionFiles(
  result: unknown,
  fallbackWorkstream?: string,
): Array<{ key: string; sessionFile: string }> {
  const raw = textFromToolResult(result);
  if (!raw.includes("sessionFile")) return [];
  const out: Array<{ key: string; sessionFile: string }> = [];
  const add = (ws: unknown, name: unknown, sessionFile: unknown) => {
    const w = typeof ws === "string" && ws ? ws : fallbackWorkstream;
    if (w && typeof name === "string" && name && typeof sessionFile === "string" && sessionFile) {
      out.push({ key: `${w}/${name}`, sessionFile });
    }
  };
  for (const data of parseEnvelopeCandidates(raw)) {
    // `mu agent spawn --send --json`: { agent: { name, workstream }, send?: { sessionFile } }
    const agent =
      typeof data.agent === "object" && data.agent !== null
        ? (data.agent as Record<string, unknown>)
        : undefined;
    const send =
      typeof data.send === "object" && data.send !== null
        ? (data.send as Record<string, unknown>)
        : undefined;
    if (agent) {
      add(
        agent.workstream ?? data.workstreamName,
        agent.name,
        send?.sessionFile ?? data.sessionFile,
      );
    }
    // `mu agent wait --json`: { agents: [{ name, workstreamName, sessionFile }] }
    if (Array.isArray(data.agents)) {
      for (const entry of data.agents) {
        if (typeof entry !== "object" || entry === null) continue;
        const a = entry as Record<string, unknown>;
        add(a.workstreamName ?? a.workstream, a.name, a.sessionFile);
      }
    }
    // `mu wait --json`: { snapshots: [{ ref, owner, sessionFile }] }
    if (Array.isArray(data.snapshots)) {
      for (const entry of data.snapshots) {
        if (typeof entry !== "object" || entry === null) continue;
        const s = entry as Record<string, unknown>;
        if (typeof s.sessionFile !== "string" || !s.sessionFile) continue;
        const ref = typeof s.ref === "string" ? s.ref : "";
        const refBody = ref.includes(":") ? ref.slice(ref.indexOf(":") + 1) : ref;
        const slash = refBody.indexOf("/");
        const ws = slash > 0 ? refBody.slice(0, slash) : fallbackWorkstream;
        const name =
          typeof s.owner === "string" && s.owner
            ? s.owner
            : slash > 0
              ? refBody.slice(slash + 1)
              : undefined;
        add(ws, name, s.sessionFile);
      }
    }
  }
  return out;
}

function modelFromCommand(command: string | null | undefined): string | undefined {
  if (!command) return undefined;
  const m = command.match(/(?:^|\s)--model(?:\s+|=)(\S+)/);
  return m?.[1];
}

/** Build a `T3SubagentRun` for the live workers of a workstream. */
export function buildT3WorkersRun(
  runId: string,
  workstream: string,
  agents: readonly Record<string, unknown>[],
  sessionFiles: ReadonlyMap<string, string>,
  opts: { selfAgentName?: string; skipNames?: ReadonlySet<string> } = {},
): T3SubagentRun | undefined {
  const children: T3SubagentChild[] = [];
  for (const agent of agents) {
    const name = typeof agent.name === "string" ? agent.name : undefined;
    if (!name) continue;
    if (opts.selfAgentName && name === opts.selfAgentName) continue;
    if (opts.skipNames?.has(name)) continue;
    const stateStr = typeof agent.state === "string" ? agent.state : undefined;
    const model = modelFromCommand(typeof agent.command === "string" ? agent.command : undefined);
    const sessionFile = sessionFiles.get(`${workstream}/${name}`);
    children.push(
      sanitizeT3Child({
        id: `worker:${workstream}/${name}`,
        agent: name,
        state: mapWorkerStateToT3State(stateStr),
        ...(model ? { model } : {}),
        ...(sessionFile ? { sessionFile } : {}),
        ...(stateStr ? { progress: stateStr } : {}),
      }),
    );
  }
  if (children.length === 0) return undefined;
  return {
    id: runId,
    state: deriveT3RunState(children),
    children,
  };
}

/** Build a `T3TodoPayload` from `mu task list --json` items (excluding internal delegate tasks). */
export function buildT3TodoPayload(
  workstream: string,
  items: readonly Record<string, unknown>[],
): T3TodoPayload | undefined {
  const steps: T3TodoStep[] = [];
  for (const item of items) {
    if (item.kind === "delegate") continue;
    const id = typeof item.id === "string" ? item.id : undefined;
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const text = id && title ? `${id}: ${title}` : title || id;
    if (!text) continue;
    steps.push({
      ...(id ? { id } : {}),
      text,
      status: mapTaskStatusToTodoStatus(typeof item.status === "string" ? item.status : undefined),
    });
  }
  if (steps.length === 0) return undefined;
  return {
    id: `mu:${workstream}`,
    explanation: `mu:${workstream}`,
    steps,
  };
}

export interface T3TodoApi {
  on(
    event:
      | "session_start"
      | "session_shutdown"
      | "agent_start"
      | "agent_end"
      | "agent_settled"
      | "tool_execution_start"
      | "tool_execution_end",
    handler: (event: unknown, ctx: T3WidgetCtx) => unknown,
  ): unknown;
}

/**
 * Project the session's active non-`scratch` `mu` workstream to T3 Code's
 * native Todo List card (`t3-todo`) and (when `subagentsHub` is given) live
 * worker cards in `t3-subagents`, in Pi RPC mode only.
 *
 * Option A (session-scoped): starts with `$MU_WORKSTREAM` (if non-`scratch`)
 * or activates once the agent touches a non-`scratch` workstream during the
 * session via `bash` (`mu ... -w <ws>`) or `mu_delegate`.
 */
export function registerT3Todo(
  pi: T3TodoApi,
  run: MuRunner,
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  subagentsHub?: T3SubagentsHub,
  opts: { pollMs?: number } = {},
): void {
  // Never run inside managed worker/delegate children (only unmanaged pi or orchestrator).
  if (env.MU_MANAGED_AGENT && env.MU_ORCHESTRATOR !== "1") return;

  let activeWorkstream = validNonScratchWorkstream(env.MU_WORKSTREAM);
  const selfAgentName = env.MU_AGENT_NAME?.trim() || undefined;
  const nonce = randomBytes(3).toString("hex");
  const pollMs = opts.pollMs ?? WORKER_IDLE_POLL_MS;
  let uiSetWidget: ((key: string, lines: string[] | undefined) => void) | undefined;
  let activeTurn = false;
  let closed = false;
  let lastLine: string | undefined;
  let refreshing = false;
  let refreshQueued = false;
  let workerRunSeq = 0;
  /** Currently active (non-settled) worker run tracked in T3, if any. */
  let activeWorkerRun: { id: string; ws: string; turnSeq: number } | undefined;
  let turnSeq = 0;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const activeTools = new Map<string, { toolName?: string; args?: unknown }>();
  const workerSessionFiles = new Map<string, string>();

  const stopPolling = () => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  };

  const bind = (ctx: T3WidgetCtx | undefined) => {
    const fn = bindRpcWidget(ctx, argv);
    if (fn) uiSetWidget = fn;
    subagentsHub?.bind(ctx);
  };

  const emitLine = (line: string | undefined) => {
    if (line === lastLine) return;
    lastLine = line;
    try {
      uiSetWidget?.(T3_TODO_WIDGET_KEY, line === undefined ? undefined : [line]);
    } catch {
      // a UI fault must never break a turn
    }
  };

  const updateWorkers = (ws: string, rawAgents: readonly Record<string, unknown>[]) => {
    if (!subagentsHub) return;
    const skipNames = subagentsHub.sourceAgentNames("delegates");
    const candidateId =
      activeWorkerRun && activeWorkerRun.ws === ws && activeWorkerRun.turnSeq === turnSeq
        ? activeWorkerRun.id
        : `mu-workers:${ws}:${nonce}-${workerRunSeq + 1}`;
    const built = buildT3WorkersRun(candidateId, ws, rawAgents, workerSessionFiles, {
      ...(selfAgentName ? { selfAgentName } : {}),
      skipNames,
    });

    if (built && isT3SubagentActive(built.state)) {
      // Only register a brand new worker run while a turn is active so T3 can anchor it.
      if (!activeWorkerRun || activeWorkerRun.id !== built.id) {
        if (!activeTurn) return;
        workerRunSeq++;
        activeWorkerRun = { id: built.id, ws, turnSeq };
      }
      subagentsHub.setSourceRuns("workers", [built]);
      return;
    }

    // All workers are idle or gone: if we had an active worker run, settle it once
    // (using its existing id so T3 transitions it to terminal and releases keep-alive),
    // then clear `activeWorkerRun` so the next busy cycle mints a fresh run id.
    if (activeWorkerRun) {
      const settledId = activeWorkerRun.id;
      activeWorkerRun = undefined;
      stopPolling();
      if (built) {
        subagentsHub.setSourceRuns("workers", [{ ...built, id: settledId }]);
      } else {
        subagentsHub.setSourceRuns("workers", []);
      }
    }
  };

  const refresh = async (workersOnly = false): Promise<void> => {
    if (closed || !uiSetWidget || !activeWorkstream) return;
    if (!workersOnly && !activeTurn) return;
    if (workersOnly && !activeWorkerRun) return;
    if (refreshing) {
      refreshQueued = true;
      return;
    }
    refreshing = true;
    try {
      const ws = activeWorkstream;
      const [tasksRes, agentsRes] = await Promise.all([
        !workersOnly && activeTurn
          ? run(["task", "list", "-w", ws, "--all", "--json"]).catch(() => undefined)
          : Promise.resolve(undefined),
        subagentsHub
          ? run(["agent", "list", "-w", ws, "--json"]).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      if (closed || activeWorkstream !== ws) return;

      if (tasksRes && tasksRes.code === 0 && activeTurn) {
        const data = parseOkEnvelope(tasksRes.stdout);
        const rawItems = Array.isArray(data?.items)
          ? (data.items as Record<string, unknown>[])
          : undefined;
        if (rawItems) {
          const payload = buildT3TodoPayload(ws, rawItems);
          emitLine(payload ? serializeT3Todo(payload) : undefined);
        }
      }

      if (subagentsHub && agentsRes && agentsRes.code === 0) {
        const data = parseOkEnvelope(agentsRes.stdout);
        const rawAgents = Array.isArray(data?.agents)
          ? (data.agents as Record<string, unknown>[])
          : undefined;
        if (rawAgents) updateWorkers(ws, rawAgents);
      }
    } finally {
      refreshing = false;
      if (refreshQueued && !closed && (activeTurn || activeWorkerRun !== undefined)) {
        refreshQueued = false;
        void refresh(!activeTurn);
      } else {
        refreshQueued = false;
      }
    }
  };

  const startPollingIfWorkersActive = () => {
    if (closed || !activeWorkerRun || pollTimer !== undefined || pollMs <= 0) return;
    pollTimer = setInterval(() => {
      if (closed || !activeWorkerRun) {
        stopPolling();
        return;
      }
      void refresh(true);
    }, pollMs);
    pollTimer.unref?.();
  };

  pi.on("session_start", (_e, ctx) => {
    closed = false;
    bind(ctx);
  });

  pi.on("agent_start", (_e, ctx) => {
    bind(ctx);
    stopPolling();
    activeTurn = true;
    turnSeq++;
    subagentsHub?.flush();
    if (activeWorkstream && uiSetWidget) void refresh(false);
  });

  pi.on("tool_execution_start", (e, ctx) => {
    bind(ctx);
    const ev = e as { toolCallId?: unknown; toolName?: unknown; args?: unknown } | undefined;
    if (typeof ev?.toolCallId === "string") {
      activeTools.set(ev.toolCallId, {
        ...(typeof ev.toolName === "string" ? { toolName: ev.toolName } : {}),
        ...(ev.args !== undefined ? { args: ev.args } : {}),
      });
    }
  });

  pi.on("tool_execution_end", (e, ctx) => {
    bind(ctx);
    const ev = e as
      | { toolCallId?: unknown; toolName?: unknown; args?: unknown; result?: unknown }
      | undefined;
    const saved = typeof ev?.toolCallId === "string" ? activeTools.get(ev.toolCallId) : undefined;
    if (typeof ev?.toolCallId === "string") activeTools.delete(ev.toolCallId);
    const toolName = typeof ev?.toolName === "string" ? ev.toolName : saved?.toolName;
    const args = ev?.args !== undefined ? ev.args : saved?.args;

    const touched = extractTouchedWorkstream(toolName, args);
    if (touched) activeWorkstream = touched;

    if (toolName === "bash" && ev?.result !== undefined) {
      for (const { key, sessionFile } of extractWorkerSessionFiles(ev.result, activeWorkstream)) {
        workerSessionFiles.set(key, sessionFile);
      }
    }

    if (!uiSetWidget || !activeWorkstream || !activeTurn) return;
    const shouldRefresh =
      touched !== undefined ||
      (toolName === "bash" &&
        typeof (args as { command?: unknown } | undefined)?.command === "string" &&
        isMuBashCommand((args as { command: string }).command)) ||
      toolName === "mu_delegate" ||
      toolName === "mu_delegate_cancel" ||
      toolName === "mu_delegate_reissue";
    if (shouldRefresh) void refresh(false);
  });

  pi.on("agent_end", () => {
    activeTurn = false;
    startPollingIfWorkersActive();
  });

  pi.on("agent_settled", () => {
    activeTurn = false;
    activeTools.clear();
    startPollingIfWorkersActive();
  });

  pi.on("session_shutdown", () => {
    closed = true;
    activeTurn = false;
    refreshQueued = false;
    activeWorkerRun = undefined;
    stopPolling();
    activeTools.clear();
    emitLine(undefined);
    subagentsHub?.setSourceRuns("workers", []);
  });
}
