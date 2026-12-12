/**
 * mu pi extension: serves the per-agent control socket from inside the
 * agent's interactive pi, so mu gets exact send / status / wait without
 * replacing the TUI or scraping the pane.
 *
 * Inert unless `$MU_CTL_SOCK` is set (mu injects it at spawn). Imports
 * nothing from mu except the protocol, and nothing from pi: the pi API is
 * typed structurally below so pi stays a peer, not a dependency.
 */
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import {
  CTL_COMMANDS,
  CTL_EFFORTS,
  CTL_FEATURES,
  CTL_MSGID_MAX_LENGTH,
  CTL_MSGID_MEMORY,
  CTL_OPS,
  CTL_PROTOCOL_VERSION,
  type CtlBlocked,
  type CtlCommandName,
  type CtlReply,
  type CtlState,
  type CtlTool,
  encode,
  INCARNATION_MISMATCH,
  LineDecoder,
  parseModelRef,
  UNKNOWN_OP_PREFIX,
} from "../src/ctl/protocol.js";
import {
  type DelegateCtx,
  defaultRunner,
  delegateEnabled,
  type MuDelegateApi,
  type MuRunner,
  registerDelegate,
} from "./delegate.js";
import { claimDelegatesStatus, claimPaneRole, clearPaneRole } from "./delegate-osc.js";
import { claimPendingPaneOption } from "./delegate-pane-option.js";
import { type ActorSessionManager, withActor } from "./mu-run.js";
import {
  type MuNudgeApi,
  parallelSettle,
  registerCloseNudge,
  registerNudge,
  withQueuedInput,
} from "./nudge.js";
import { createT3SubagentsHub, isRpcArgv, registerT3Todo } from "./t3-widgets.js";

/** The mu package version, baked in by tsup's `define`; absent when run from source. */
declare const __MU_VERSION__: string | undefined;
const EXT_VERSION = typeof __MU_VERSION__ === "string" ? __MU_VERSION__ : undefined;

/** The slice of pi's ExtensionContext this extension uses. */
export interface MuPiContext extends DelegateCtx {
  /** pi's session manager: the session file, the id the settle wait runs as, a navigate's entry. */
  sessionManager?: {
    getSessionFile(): string | undefined;
    getSessionId?(): string;
    getEntry?(id: string): unknown;
    getEntries?(): unknown[];
    getLeafId?(): string | null;
  };
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  abort(): void;
  /** pi's run mode: "tui", "rpc", "json" or "print"; absent on older pi. */
  mode?: string;
  /** The session's active model; absent before pi picks one. */
  model?: { provider: string; id: string };
  /** pi's model registry: resolves a `model` op's `<provider>/<id>`. */
  modelRegistry?: { find(provider: string, id: string): unknown };
}

/** The slice of pi's ReplacedSessionContext: bound to the NEW session. */
export interface MuPiReplacedContext extends MuPiContext {
  sendUserMessage(text: string): Promise<void>;
}

/** The slice of pi's ExtensionCommandContext (command handlers only). */
export interface MuPiCommandContext extends MuPiContext {
  newSession(options?: {
    withSession?: (ctx: MuPiReplacedContext) => Promise<void>;
  }): Promise<{ cancelled: boolean }>;
  reload(): Promise<void>;
  /** pi's UI, with the editor a navigate may clear. */
  ui?: NonNullable<MuPiContext["ui"]> & {
    getEditorText?(): string;
    setEditorText?(text: string): void;
  };
  /** Move the leaf within the session (pi's /tree); absent on a pi too old to have it. */
  navigateTree?(
    targetId: string,
    options?: { summarize?: boolean },
  ): Promise<{ cancelled: boolean }>;
  compact(options?: {
    customInstructions?: string;
    onComplete?: (result: unknown) => void;
    onError?: (error: Error) => void;
  }): void;
}

/** The slice of pi's ExtensionAPI this extension uses. */
export interface MuPiApi extends MuDelegateApi {
  on(
    event:
      | "session_start"
      | "session_shutdown"
      | "session_before_compact"
      | "agent_start"
      | "agent_end"
      | "agent_settled"
      | "tool_execution_start"
      | "tool_execution_update"
      | "tool_execution_end"
      | "message_start"
      | "ui_prompt_start"
      | "ui_prompt_end"
      | Parameters<MuNudgeApi["on"]>[0],
    handler: (event: unknown, ctx: MuPiContext) => unknown,
  ): unknown;
  sendUserMessage(
    text: string,
    options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
  ): void | Promise<void>;
  registerCommand(
    name: string,
    options: {
      description: string;
      handler: (args: string, ctx: MuPiCommandContext) => Promise<void>;
    },
  ): void;
  /** Switch the session's model; false when its provider has no auth. */
  setModel?(model: unknown): Promise<boolean>;
  getThinkingLevel?(): string;
  setThinkingLevel?(level: string): void;
}

/** Internal command behind the `fresh` op: new session + prompt, inside pi. */
export const FRESH_COMMAND = "mu-fresh";
/** The extension's own bound on a fresh op that never reaches agent_start. */
export const FRESH_TIMEOUT_MS = 30_000;
/** Internal command behind the `navigate` op: navigateTree (+ prompt), inside pi. */
export const NAVIGATE_COMMAND = "mu-navigate";
/** Internal command behind the `command` op, per session command: `mu-new`, ... */
export function commandName(name: CtlCommandName): string {
  return `mu-${name}`;
}
/** The extension's own bound on a `command` op that never completes. */
export const COMMAND_TIMEOUT_MS = 30_000;
/** Cap on `lastText` in a wait reply, in UTF-8 bytes (before the marker).
 *  A longer message keeps its TAIL: the final lines (a CLOSE block) are
 *  what a consumer reads, and the reply says `lastTextTruncated: true`. */
export const LAST_TEXT_MAX_BYTES = 64 * 1024;
export const LAST_TEXT_TRUNCATED = "[truncated, see pane]";
/** How long session_start waits for another pi to answer on the socket path. */
export const LIVE_PROBE_MS = 500;

type Reply = CtlReply;
const V = CTL_PROTOCOL_VERSION;

/** A running tool as `status` reports it; an entry from older code (a /reload) may lack `output`. */
function toolStatus(
  t: { name: string; since: number; output?: number } | undefined,
): CtlTool | null {
  if (t === undefined) return null;
  return {
    name: t.name,
    since: t.since,
    quiet_ms: Math.max(0, Date.now() - (t.output ?? t.since)),
  };
}

function fail(error: string): Reply {
  return { v: V, ok: false, error };
}

/** Best effort: the version of the pi package running this process. */
function detectPiVersion(): string | undefined {
  try {
    const entry = process.argv[1];
    if (!entry) return undefined;
    let dir = dirname(realpathSync(entry));
    for (let i = 0; i < 6; i++) {
      const pkgPath = join(dir, "package.json");
      if (existsSync(pkgPath)) {
        const pkg: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (typeof pkg === "object" && pkg !== null) {
          const { name, version } = pkg as { name?: unknown; version?: unknown };
          if (typeof name === "string" && /pi/.test(name) && typeof version === "string") {
            return version;
          }
        }
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch {
    // Unknown version is reported as absent, never as an error.
  }
  return undefined;
}

function str(o: Record<string, unknown>, k: string): string | undefined {
  const x = o[k];
  return typeof x === "string" ? x : undefined;
}

function num(o: Record<string, unknown>, k: string): number | undefined {
  const x = o[k];
  return typeof x === "number" && Number.isFinite(x) ? x : undefined;
}

/** pi lands a navigate to a user or custom message on that entry's parent. */
function landsOnParent(e: unknown): e is { id: string; parentId: string | null } {
  if (typeof e !== "object" || e === null) return false;
  const { type, message } = e as { type?: unknown; message?: { role?: unknown } };
  return type === "custom_message" || (type === "message" && message?.role === "user");
}

/**
 * pi 1.6.1's navigateTree returns ok WITHOUT moving when the target is its
 * raw leaf, so a prompt on the leaf (unanswered, or a custom message) cannot
 * be navigated before directly. Leave the leaf first: via the target's
 * parent (pi lands there or one higher), else, at a root, via any entry pi
 * would not land back on the target from. undefined: no detour needed.
 */
function rawLeafDetour(
  sm: MuPiContext["sessionManager"],
  entryId: string,
): { via: string } | { refuse: string } | undefined {
  const target = sm?.getEntry?.(entryId);
  if (!landsOnParent(target) || sm?.getLeafId?.() !== entryId) return undefined;
  if (target.parentId !== null) return { via: target.parentId };
  for (const e of sm.getEntries?.() ?? []) {
    const id = (e as { id?: unknown } | null)?.id;
    if (typeof id !== "string" || id === entryId) continue;
    const landing = landsOnParent(e) ? e.parentId : id;
    if (landing !== entryId) return { via: id };
  }
  return {
    refuse: `pi cannot move before entry ${entryId}: it is the session's parentless leaf with no other entry to step out to (pi ignores a navigate to its own leaf)`,
  };
}

/** A `fresh` op in flight: its prompt and the reply it is waiting to send. */
type PendingFresh = {
  text: string;
  /** Set once the new session exists, so its agent_start is the prompt's. */
  armed: boolean;
  settle: (r: Reply) => void;
};

/** A `navigate` op in flight: its target, the prompt to send after, and its reply. */
type PendingNavigate = {
  entryId: string;
  text?: string;
  /** Set once the move is done and `text` is being sent, so agent_start is its run. */
  armed: boolean;
  /** Set while pi's navigateTree runs: a timeout then cannot stop the move. */
  moving?: boolean;
  settle: (r: Reply) => void;
};

/** A `command` op in flight: the session command and its pending reply. */
type PendingCommand = {
  name: CtlCommandName;
  instructions?: string;
  /** reload: set by the session_start (reason reload) the reload produced. */
  reloaded: boolean;
  settle: (r: Reply) => void;
};

/**
 * Process-global state, keyed by socket path. pi re-runs this factory
 * for every session (a /new or /mu-fresh replaces the extension runtime),
 * so the socket server, the run counters and an in-flight fresh must
 * outlive any one runtime. Each runtime refreshes `pi` and `handle`.
 */
type Shared = {
  server?: Server;
  /** Set by bind(): another pi serves the socket, so this pi is not the agent. */
  nested?: boolean;
  /** Inode of the socket file this process bound; the only file it may unlink. */
  ino?: number;
  conns: Set<Socket>;
  /** Minted with the entry, so once per pi process per socket; /new and /reload keep it. */
  incarnation: string;
  /** Last CTL_MSGID_MEMORY accepted msgIds (insertion order), with the runs the reply carried. */
  accepted: Map<string, { runs: number; at: number }>;
  /** Held waits; called with "settle" on agent_settled, "blocked" on ui_prompt_start. */
  waiters: Set<(why: "settle" | "blocked") => void>;
  state: CtlState;
  since: number;
  runs: number;
  /** Tools executing now by toolCallId, insertion order (the last is the one `status` reports); `output` is when it last reported output. */
  tools: Map<string, { name: string; since: number; output: number }>;
  /** Final assistant text of the last settled run; served by `wait`. */
  lastText: string;
  /** True when `lastText` lost its head to the tail cap. */
  lastTextTruncated?: boolean;
  /** Captured on agent_end, published to `lastText` on agent_settled. */
  endText?: string;
  endTextTruncated?: boolean;
  /** Error that ended the last settled run, if any; served by `wait`. */
  lastError?: string;
  endError?: string;
  /** Session file of the last settled run; served by `wait`. */
  sessionFile?: string;
  ctx?: MuPiContext;
  pi: MuPiApi;
  handle: (req: Record<string, unknown>, conn: Socket) => Promise<Reply>;
  fresh?: PendingFresh;
  command?: PendingCommand;
  navigate?: PendingNavigate;
  /** True while pi's `ctx.navigateTree` promise is still settling (even after ctl timeout). */
  navMoving?: boolean;
  /** Set if a timed-out `navigateTree` still moved pi's live leaf; blocks ordinary `send` until an explicit navigate or fresh session. */
  staleBranch?: string;
};

const SHARED = Symbol.for("mu.pi.ctl");
type SharedMap = Map<string, Shared>;

function sharedMap(): SharedMap {
  const g = globalThis as { [SHARED]?: SharedMap };
  g[SHARED] ??= new Map();
  return g[SHARED];
}

/**
 * Text of the last assistant message in an agent_end event's `messages`:
 * its text parts joined, no tool calls or thinking. "" when there is none.
 * `truncated` when the tail cap cut the head off.
 */
export function lastAssistantText(event: unknown): { text: string; truncated: boolean } {
  const msgs =
    typeof event === "object" && event !== null
      ? (event as { messages?: unknown }).messages
      : undefined;
  if (!Array.isArray(msgs)) return { text: "", truncated: false };
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m: unknown = msgs[i];
    if (typeof m !== "object" || m === null) continue;
    const { role, content } = m as { role?: unknown; content?: unknown };
    if (role !== "assistant") continue;
    if (typeof content === "string") return capTail(content);
    if (!Array.isArray(content)) return { text: "", truncated: false };
    const parts = content.flatMap((c: unknown) => {
      if (typeof c !== "object" || c === null) return [];
      const { type, text } = c as { type?: unknown; text?: unknown };
      return type === "text" && typeof text === "string" ? [text] : [];
    });
    return capTail(parts.join(""));
  }
  return { text: "", truncated: false };
}

/** The final assistant message's error, when the run stopped on one
 *  (pi's own retries exhausted: overloaded, connection, auth). */
export function lastAssistantError(event: unknown): string | undefined {
  const msgs =
    typeof event === "object" && event !== null
      ? (event as { messages?: unknown }).messages
      : undefined;
  if (!Array.isArray(msgs)) return undefined;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m: unknown = msgs[i];
    if (typeof m !== "object" || m === null) continue;
    const { role, stopReason, errorMessage } = m as {
      role?: unknown;
      stopReason?: unknown;
      errorMessage?: unknown;
    };
    if (role !== "assistant") continue;
    if (stopReason !== "error") return undefined;
    return typeof errorMessage === "string" && errorMessage !== ""
      ? capText(errorMessage)
      : "unknown error";
  }
  return undefined;
}

/** Keep the last LAST_TEXT_MAX_BYTES bytes, the marker on its own first line. */
function capTail(text: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= LAST_TEXT_MAX_BYTES) return { text, truncated: false };
  const buf = Buffer.from(text, "utf8");
  // Cut on bytes; drop a code point split by the cut.
  const tail = buf
    .subarray(buf.length - LAST_TEXT_MAX_BYTES)
    .toString("utf8")
    .replace(/^\uFFFD/, "");
  return { text: `${LAST_TEXT_TRUNCATED}\n${tail}`, truncated: true };
}

function capText(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= LAST_TEXT_MAX_BYTES) return text;
  // Cut on bytes; drop a code point split by the cut.
  const cut = Buffer.from(text, "utf8").subarray(0, LAST_TEXT_MAX_BYTES).toString("utf8");
  return `${cut.replace(/\uFFFD$/, "")}\n${LAST_TEXT_TRUNCATED}`;
}

/** Open extension dialogs, outermost first; process-global like Shared. */
type UiPrompts = { open: { kind: string; title?: string }[]; since: number };
const UI_PROMPTS = Symbol.for("mu.pi.uiPrompts");

function uiPrompts(): UiPrompts {
  const g = globalThis as { [UI_PROMPTS]?: UiPrompts };
  g[UI_PROMPTS] ??= { open: [], since: 0 };
  return g[UI_PROMPTS];
}

/** The open extension dialog pi is waiting on (innermost), or undefined. */
export function uiBlocked(): CtlBlocked | undefined {
  const u = uiPrompts();
  const top = u.open[u.open.length - 1];
  if (!top) return undefined;
  return {
    kind: top.kind,
    ...(top.title !== undefined ? { title: top.title } : {}),
    since: u.since,
  };
}

/** Whether pi is waiting on a blocking extension dialog right now. */
export function isUiBlocked(): boolean {
  return uiPrompts().open.length > 0;
}

function promptOf(event: unknown): { kind: string; title?: string } {
  const e = typeof event === "object" && event !== null ? (event as Record<string, unknown>) : {};
  const kind = typeof e.kind === "string" ? e.kind : "custom";
  const title = typeof e.title === "string" && e.title !== "" ? e.title : undefined;
  return { kind, ...(title !== undefined ? { title } : {}) };
}

/** Track ui_prompt_start / ui_prompt_end; `onStart` runs after each start. */
function trackUiPrompts(pi: MuPiApi, onStart: () => void = () => {}): void {
  pi.on("ui_prompt_start", (e) => {
    const u = uiPrompts();
    if (u.open.length === 0) u.since = Date.now();
    u.open.push(promptOf(e));
    onStart();
  });
  // A new runtime has no dialog open: drop any whose end a replaced
  // session never delivered.
  pi.on("session_start", () => {
    uiPrompts().open.length = 0;
  });
  pi.on("ui_prompt_end", (e) => {
    const u = uiPrompts();
    // Close the innermost dialog of this kind; prompts nest, so ends come LIFO.
    const { kind } = promptOf(e);
    let i = u.open.length - 1;
    while (i >= 0 && u.open[i]?.kind !== kind) i--;
    u.open.splice(i >= 0 ? i : u.open.length - 1, 1);
  });
}

/** Inode at `path`, or undefined when there is no file. */
function inodeOf(path: string): number | undefined {
  try {
    return statSync(path).ino;
  } catch {
    return undefined;
  }
}

/**
 * Whether some process is serving `path`. Refused / missing means a stale
 * file. A connect that neither succeeds nor fails in time counts as live:
 * never steal a socket on a guess.
 */
function socketIsLive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = connect(path);
    const done = (live: boolean) => {
      clearTimeout(timer);
      c.destroy();
      resolve(live);
    };
    const timer = setTimeout(() => done(true), LIVE_PROBE_MS);
    c.once("connect", () => done(true));
    c.once("error", (e: NodeJS.ErrnoException) =>
      done(e.code !== "ENOENT" && e.code !== "ECONNREFUSED"),
    );
  });
}

/** Per-process counter so a rebind never reuses a temp name a closing server owns. */
let bindSeq = 0;

function reasonOf(event: unknown): string | undefined {
  const r =
    typeof event === "object" && event !== null
      ? (event as { reason?: unknown }).reason
      : undefined;
  return typeof r === "string" ? r : undefined;
}

export default function muPi(pi: MuPiApi, base: MuRunner = defaultRunner()): void {
  // Every mu this extension runs records this session as its actor (ops'
  // actor_session / actor_anchor). Registered first: other session_start
  // handlers already run mu.
  let session: ActorSessionManager | undefined;
  pi.on("session_start", (_e, c) => {
    session = c?.sessionManager;
  });
  const run = withActor(base, () => session);
  const subagentsHub = createT3SubagentsHub();
  const delegates = registerDelegate(pi, run, subagentsHub);
  if (isRpcArgv()) registerT3Todo(pi, run, process.env, process.argv, subagentsHub);
  // Identity follows the bind: a pi that finds MU_CTL_SOCK served by
  // another pi is nested and gets none of the agent's nudges.
  const nested = serveCtl(pi);
  // Every shutdown clears the Rex role record; the next session_start re-reports it.
  pi.on("session_shutdown", () => {
    clearPaneRole();
  });
  // The settle wait and the close nudge run in parallel, as one handler.
  // A delegate wake on its way starts a turn whose settle waits; an open
  // dialog means nobody is driving. Either holds the nudges. The settle wait
  // shows delegate answers and tells the delegate side which, so it wakes pi
  // only for answers no settle showed.
  const hold = withQueuedInput(() =>
    delegates.answerPending() ? "wake" : isUiBlocked() ? "blocked" : undefined,
  );
  const settle = parallelSettle(pi, hold);
  registerNudge(settle.api, run, undefined, nested, hold, delegates.delivered);
  registerCloseNudge(settle.api, run, process.env, nested, hold);
  settle.flush();
}

/**
 * A pi with no UI (print, json or rpc mode) shares a pane it does not own, so
 * it never claims or writes `@mu_pending`, managed or not.
 */
function headless(c: { hasUI?: boolean; mode?: string } | undefined): boolean {
  return c?.hasUI === false || (c?.mode !== undefined && c.mode !== "tui");
}

/** The pane's own pi claims its tmux `@mu_pending`, its `mu/delegates` record, and reports its Rex `mu/role`. */
function claimPane(owner: boolean): void {
  void claimPendingPaneOption(owner);
  claimPaneRole(owner);
  // No delegates here (a managed worker, MU_DELEGATE=0): no record to write or clear.
  claimDelegatesStatus(owner && delegateEnabled());
}

/**
 * Child side: serve `$MU_CTL_SOCK` for the mu that spawned this pi.
 * Returns whether this pi is nested (another pi serves the socket), read
 * from the process-global state so a reloaded runtime sees the decision.
 */
function serveCtl(pi: MuPiApi): () => boolean {
  const sock = process.env.MU_CTL_SOCK;
  if (!sock) {
    trackUiPrompts(pi);
    // No control socket: a pi started outside mu owns its pane's `@mu_pending`,
    // unless it has no UI (a nested `pi -p` in a human's pi pane).
    pi.on("session_start", async (_e, c) => {
      claimPane(!headless(c));
    });
    return () => false;
  }
  const sockPath: string = sock;
  const piVersion = detectPiVersion();

  const map = sharedMap();
  const existing = map.get(sockPath);
  const g: Shared = existing ?? {
    conns: new Set(),
    incarnation: randomUUID(),
    accepted: new Map(),
    waiters: new Set(),
    state: "idle",
    since: Date.now(),
    runs: 0,
    tools: new Map(),
    lastText: "",
    pi,
    handle,
  };
  g.pi = pi;
  g.handle = handle;
  // A /reload can hand us an entry minted by older code that lacks later fields.
  (g as Partial<Shared>).incarnation ??= randomUUID();
  (g as Partial<Shared>).accepted ??= new Map();
  (g as Partial<Shared>).tools ??= new Map();
  map.set(sockPath, g);

  /** A stale ctx or pi (mid session switch) throws on read; fail closed to busy. */
  const status = () => {
    try {
      // No ctx: between session_shutdown and the next session_start. Read nothing stale.
      if (!g.ctx) throw new Error("no ctx");
      return statusNow();
    } catch {
      return {
        incarnation: g.incarnation,
        state: "busy" as CtlState,
        since: g.since,
        runs: g.runs,
        pending: false,
      };
    }
  };

  const statusNow = () => ({
    incarnation: g.incarnation,
    state: g.state,
    since: g.since,
    runs: g.runs,
    pending: g.ctx?.hasPendingMessages() ?? false,
    tool: toolStatus([...g.tools.values()].at(-1)),
    ...sessionFileOf(g.ctx),
    ...blockedField(),
    ...modelFields(),
  });

  /** The session's model and thinking level, as far as this pi reports them. */
  const modelFields = (): { model?: string; thinkingLevel?: string } => {
    const m = g.ctx?.model;
    const level = g.pi.getThinkingLevel?.();
    return {
      ...(m ? { model: `${m.provider}/${m.id}` } : {}),
      ...(level !== undefined ? { thinkingLevel: level } : {}),
    };
  };

  /** Remember an accepted msgId with the `runs` its reply carried; evicts the oldest. */
  const remember = (id: string | undefined, runs: number): void => {
    if (id === undefined) return;
    g.accepted.delete(id);
    g.accepted.set(id, { runs, at: Date.now() });
    for (const old of g.accepted.keys()) {
      if (g.accepted.size <= CTL_MSGID_MEMORY) break;
      g.accepted.delete(old);
    }
  };

  const blockedField = (): { blocked?: CtlBlocked } => {
    const b = uiBlocked();
    return b ? { blocked: b } : {};
  };

  trackUiPrompts(pi, () => {
    for (const w of [...g.waiters]) w("blocked");
  });

  // Each settle takes the op it answers when a handler that may outlive its
  // op (a timeout, then a late resume) calls it: a stale handler must never
  // answer the op queued after its own.
  const settleFresh = (r: Reply, mine?: PendingFresh) => {
    const f = g.fresh;
    if (!f || (mine && f !== mine)) return;
    g.fresh = undefined;
    f.settle(r);
  };

  const settleNavigate = (r: Reply, mine?: PendingNavigate) => {
    const n = g.navigate;
    if (!n || (mine && n !== mine)) return;
    g.navigate = undefined;
    n.settle(r);
  };

  /** One session-changing op at a time: a fresh, a command or a navigate. */
  const inFlight = (): Reply | undefined =>
    g.fresh || g.command || g.navigate || g.navMoving
      ? fail("a fresh send, command or navigate is already in progress")
      : undefined;

  const settleCommand = (r: Reply, mine?: PendingCommand) => {
    const c = g.command;
    if (!c || (mine && c !== mine)) return;
    g.command = undefined;
    c.settle(r);
  };

  pi.on("agent_start", (_e, c) => {
    g.ctx = c;
    g.state = "busy";
    g.since = Date.now();
    // The new session's run started: the fresh prompt landed.
    if (g.fresh?.armed) settleFresh({ v: V, ok: true, ...status() });
    if (g.navigate?.armed) settleNavigate({ v: V, ok: true, ...status() });
  });

  // A settled run can span several low-level runs (retry, follow-up):
  // the last agent_end before the settle holds the final answer.
  // The running tool, for the dashboard: a run that ends or settles clears it.
  pi.on("tool_execution_start", (e) => {
    const { toolCallId, toolName } = (e ?? {}) as { toolCallId?: unknown; toolName?: unknown };
    if (typeof toolCallId === "string" && typeof toolName === "string") {
      const now = Date.now();
      g.tools.set(toolCallId, { name: toolName, since: now, output: now });
    }
  });
  // Output from a tool, or from a tool it called (codemode), means it is not quiet.
  pi.on("tool_execution_update", (e) => {
    const { toolCallId, parentToolCallId } = (e ?? {}) as {
      toolCallId?: unknown;
      parentToolCallId?: unknown;
    };
    const now = Date.now();
    for (const id of [toolCallId, parentToolCallId]) {
      const t = typeof id === "string" ? g.tools.get(id) : undefined;
      if (t) t.output = now;
    }
  });
  pi.on("tool_execution_end", (e) => {
    g.tools.delete(String((e as { toolCallId?: unknown } | undefined)?.toolCallId));
  });

  pi.on("agent_end", (e) => {
    g.tools.clear();
    const cut = lastAssistantText(e);
    g.endText = cut.text;
    g.endTextTruncated = cut.truncated;
    g.endError = lastAssistantError(e);
  });

  /** The session file of `c`, as a spreadable field; {} when unknown. */
  function sessionFileOf(c: MuPiContext | undefined): { sessionFile?: string } {
    try {
      const f = c?.sessionManager?.getSessionFile();
      return f ? { sessionFile: f } : {};
    } catch {
      return {}; // stale ctx: the pointer is a convenience
    }
  }

  pi.on("agent_settled", (_e, c) => {
    g.ctx = c;
    g.state = "idle";
    g.since = Date.now();
    g.tools.clear();
    g.runs++;
    g.lastText = g.endText ?? "";
    g.lastTextTruncated = g.endTextTruncated === true;
    g.endText = undefined;
    g.endTextTruncated = undefined;
    g.lastError = g.endError;
    g.endError = undefined;
    g.sessionFile = sessionFileOf(c).sessionFile;
    for (const w of [...g.waiters]) w("settle");
  });

  pi.registerCommand(FRESH_COMMAND, {
    description: "mu internal: new session + the prompt mu queued (run by mu agent send --fresh)",
    handler: async (_args, ctx) => {
      const f = g.fresh;
      if (!f) return; // typed by hand, or timed out: nothing queued
      try {
        const r = await ctx.newSession({
          withSession: async (c) => {
            g.ctx = c;
            // Timed out while the session was being replaced: its reply
            // is gone, so the prompt must not land.
            if (g.fresh !== f) return;
            f.armed = true;
            await c.sendUserMessage(f.text);
          },
        });
        if (r.cancelled) {
          settleFresh(fail("new session was cancelled"), f);
          return;
        }
      } catch (e) {
        settleFresh(fail(e instanceof Error ? e.message : String(e)), f);
        return;
      }
      // The run finished without an agent_start we saw: still landed.
      g.staleBranch = undefined;
      settleFresh({ v: V, ok: true, ...status() }, f);
    },
  });

  pi.registerCommand(NAVIGATE_COMMAND, {
    description:
      "mu internal: move to the session entry mu queued, then its prompt (run by mu agent navigate)",
    handler: async (_args, ctx) => {
      const n = g.navigate;
      if (!n) return; // typed by hand, or timed out: nothing queued
      // The timer may fire while pi runs navigateTree (a slow
      // session_before_tree hook): past it, the op is not ours to finish.
      const live = () => g.navigate === n;
      const navigateTree = ctx.navigateTree?.bind(ctx);
      if (!navigateTree) {
        settleNavigate(fail("this pi cannot navigate the session tree from an extension"), n);
        return;
      }
      // pi puts a user message's text into an EMPTY editor; a navigate that
      // sends its own text clears that, never what the human typed.
      const draft = ctx.ui?.getEditorText?.() ?? "";
      let detoured: string | undefined;
      const move = async (id: string): Promise<boolean> => {
        n.moving = true;
        g.navMoving = true;
        try {
          const r = await navigateTree(id, { summarize: false });
          if (!live()) {
            if (!r.cancelled) g.staleBranch = id;
            return false;
          }
          if (r.cancelled) {
            settleNavigate(
              fail(
                detoured
                  ? `moved to entry ${detoured}, then: navigation was cancelled`
                  : "navigation was cancelled",
              ),
              n,
            );
          }
          return !r.cancelled;
        } finally {
          n.moving = false;
          g.navMoving = false;
        }
      };
      try {
        const detour = rawLeafDetour(ctx.sessionManager, n.entryId);
        if (detour && "refuse" in detour) {
          settleNavigate(fail(detour.refuse), n);
          return;
        }
        if (detour) {
          if (!(await move(detour.via))) return;
          detoured = detour.via;
        }
        if (!(await move(n.entryId))) return;
        g.staleBranch = undefined;
        if (n.text === undefined) {
          settleNavigate({ v: V, ok: true, ...status() }, n);
          return;
        }
        if (draft === "") ctx.ui?.setEditorText?.("");
        n.armed = true;
        // pi's sendUserMessage is fire-and-forget (the command ctx has no
        // awaitable one): the text's agent_start settles the op, else the timer.
        Promise.resolve(g.pi.sendUserMessage(n.text)).catch((e: unknown) =>
          settleNavigate(
            fail(
              `moved to entry ${n.entryId}, but the text was not sent: ${e instanceof Error ? e.message : String(e)}`,
            ),
            n,
          ),
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        settleNavigate(fail(detoured ? `moved to entry ${detoured}, then: ${msg}` : msg), n);
      }
    },
  });

  // A compaction we asked for has started: reply now, not after the
  // summary call. Errors before this point (e.g. "Nothing to compact")
  // reach the reply through compact's onError.
  pi.on("session_before_compact", () => {
    if (g.command?.name === "compact") settleCommand({ v: V, ok: true, ...status() });
  });

  /** Run the queued session command `name` with pi's command context. */
  async function runCommand(name: CtlCommandName, ctx: MuPiCommandContext): Promise<void> {
    const c = g.command;
    if (c?.name !== name) return; // typed by hand: nothing queued
    const ok = () => settleCommand({ v: V, ok: true, ...status() }, c);
    const failWith = (e: unknown) =>
      settleCommand(fail(e instanceof Error ? e.message : String(e)), c);
    try {
      if (name === "new") {
        const r = await ctx.newSession();
        if (r.cancelled) failWith("new session was cancelled");
        else ok();
      } else if (name === "reload") {
        await ctx.reload();
        // pi's reload returns quietly when it refuses (streaming, compacting).
        if (c.reloaded) ok();
        else failWith("pi did not reload (busy or compacting)");
      } else {
        ctx.compact({
          ...(c.instructions !== undefined ? { customInstructions: c.instructions } : {}),
          onComplete: ok,
          onError: failWith,
        });
      }
    } catch (e) {
      failWith(e);
    }
  }

  for (const name of CTL_COMMANDS) {
    pi.registerCommand(commandName(name), {
      description: `mu internal: /${name} requested over the control socket (mu agent send '/${name}')`,
      handler: (_args, ctx) => runCommand(name, ctx),
    });
  }

  function command(req: Record<string, unknown>): Promise<Reply> | Reply {
    const stale = incarnationRefusal(req);
    if (stale) return stale;
    const name = CTL_COMMANDS.find((n) => n === req.name);
    if (name === undefined) {
      return fail(`command must be one of ${CTL_COMMANDS.join(", ")}`);
    }
    const clash = inFlight();
    if (clash) return clash;
    const busy = !(g.ctx?.isIdle() ?? g.state === "idle");
    if (busy && req.force !== true) return fail("busy");
    const instructions = str(req, "instructions");
    return new Promise<Reply>((resolve) => {
      const timer = setTimeout(() => settleCommand(fail(`/${name} timed out`)), COMMAND_TIMEOUT_MS);
      g.command = {
        name,
        ...(instructions !== undefined ? { instructions } : {}),
        reloaded: false,
        settle: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
      };
      Promise.resolve(
        g.pi.sendUserMessage(`/${commandName(name)}`, { expandPromptTemplates: true }),
      ).catch((e: unknown) => settleCommand(fail(e instanceof Error ? e.message : String(e))));
    });
  }

  /** Switch model (and thinking level) through pi's API: no slash command, busy or idle. */
  async function model(req: Record<string, unknown>): Promise<Reply> {
    const stale = incarnationRefusal(req, "expectIncarnation");
    if (stale) return stale;
    const raw = str(req, "model");
    const ref = raw === undefined ? undefined : parseModelRef(raw);
    if (!ref) return fail("model needs a string <provider>/<id>");
    const effort = "effort" in req ? CTL_EFFORTS.find((e) => e === req.effort) : undefined;
    if ("effort" in req && effort === undefined) {
      return fail(`effort must be one of ${CTL_EFFORTS.join(", ")}`);
    }
    const registry = g.ctx?.modelRegistry;
    if (!registry || !g.pi.setModel || (effort !== undefined && !g.pi.setThinkingLevel)) {
      return fail("this pi cannot switch models from an extension");
    }
    const found = registry.find(ref.provider, ref.id);
    if (found === undefined || found === null) return fail(`unknown model ${raw}`);
    try {
      if (!(await g.pi.setModel(found))) return fail(`no auth configured for ${ref.provider}`);
      if (effort !== undefined) g.pi.setThinkingLevel?.(effort);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    return { v: V, ok: true, ...status() };
  }

  function fresh(req: Record<string, unknown>): Promise<Reply> | Reply {
    const stale = incarnationRefusal(req, "expectIncarnation");
    if (stale) return stale;
    const text = str(req, "text");
    if (text === undefined) return fail("fresh needs a string text");
    const id = msgIdOf(req);
    if (id.error) return fail(id.error);
    const clash = inFlight();
    if (clash) return clash;
    const busy = !(g.ctx?.isIdle() ?? g.state === "idle");
    if (busy && req.force !== true) return fail("busy");
    return new Promise<Reply>((resolve) => {
      const timer = setTimeout(
        () =>
          settleFresh(
            fail(
              g.fresh?.armed
                ? "fresh timed out: the new session's run did not start in time"
                : "fresh timed out (a new session may still open; the text will not be sent)",
            ),
          ),
        FRESH_TIMEOUT_MS,
      );
      g.fresh = {
        text,
        armed: false,
        settle: (r) => {
          clearTimeout(timer);
          // Every ok settle is a landed prompt (run started, or finished unseen).
          if (r.ok) remember(id.id, r.runs ?? g.runs);
          resolve(r);
        },
      };
      // expandPromptTemplates dispatches extension commands, even mid-run.
      Promise.resolve(
        g.pi.sendUserMessage(`/${FRESH_COMMAND}`, { expandPromptTemplates: true }),
      ).catch((e: unknown) => settleFresh(fail(e instanceof Error ? e.message : String(e))));
    });
  }

  /** Move the leaf (navigateTree, no summary), then send `text` if given. */
  function navigate(req: Record<string, unknown>): Promise<Reply> | Reply {
    const stale = incarnationRefusal(req, "expectIncarnation");
    if (stale) return stale;
    const entryId = str(req, "entryId");
    if (entryId === undefined || entryId === "") {
      // pi has no null target: the first prompt's entry lands on the root.
      return fail(
        "navigate needs a non-empty string entryId (to restart before the first prompt, name its user message)",
      );
    }
    if ("summarize" in req && req.summarize !== false) return fail("navigate does not summarize");
    if ("text" in req && typeof req.text !== "string")
      return fail("navigate text must be a string");
    const text = str(req, "text");
    const id = msgIdOf(req);
    if (id.error) return fail(id.error);
    const clash = inFlight();
    if (clash) return clash;
    if (!(g.ctx?.isIdle() ?? g.state === "idle")) return fail("busy");
    const sm = g.ctx?.sessionManager;
    if (sm?.getEntry && sm.getEntry(entryId) === undefined) {
      return fail(`entry ${entryId} not found`);
    }
    return new Promise<Reply>((resolve) => {
      const timer = setTimeout(
        () =>
          settleNavigate(
            fail(
              g.navigate?.armed
                ? `moved to entry ${entryId}, but the text's run did not start in time`
                : g.navigate?.moving
                  ? `navigate timed out; pi may still move to entry ${entryId}${text === undefined ? "" : ", but will not send the text"}`
                  : "navigate timed out",
            ),
          ),
        COMMAND_TIMEOUT_MS,
      );
      g.navigate = {
        entryId,
        ...(text !== undefined ? { text } : {}),
        armed: false,
        settle: (r) => {
          clearTimeout(timer);
          if (r.ok && text !== undefined) remember(id.id, r.runs ?? g.runs);
          resolve(r);
        },
      };
      Promise.resolve(
        g.pi.sendUserMessage(`/${NAVIGATE_COMMAND}`, { expandPromptTemplates: true }),
      ).catch((e: unknown) => settleNavigate(fail(e instanceof Error ? e.message : String(e))));
    });
  }

  /**
   * A request that names `expectIncarnation` is for the pi process the caller
   * saw (its spawn handshake). Another process now bound to this socket path
   * refuses it before anything is dispatched. Absent: no check.
   */
  function incarnationRefusal(
    req: Record<string, unknown>,
    key = "expectIncarnation",
  ): Reply | undefined {
    if (!(key in req) || req[key] === g.incarnation) return undefined;
    return { ...fail(INCARNATION_MISMATCH), incarnation: g.incarnation };
  }

  /** The optional msgId of `req`: absent is fine; present must be a string of 1-64 characters. */
  function msgIdOf(req: Record<string, unknown>): { id?: string; error?: string } {
    if (!("msgId" in req)) return {};
    const id = req.msgId;
    if (typeof id === "string" && id.length >= 1 && id.length <= CTL_MSGID_MAX_LENGTH)
      return { id };
    return { error: `msgId must be a string of 1-${CTL_MSGID_MAX_LENGTH} characters` };
  }

  async function handle(req: Record<string, unknown>, conn: Socket): Promise<Reply> {
    switch (req.op) {
      case "hello":
        return {
          v: V,
          ok: true,
          agent: process.env.MU_AGENT_NAME,
          workstream: process.env.MU_WORKSTREAM,
          piVersion,
          incarnation: g.incarnation,
          ops: [...CTL_OPS],
          features: [...CTL_FEATURES],
          ...(EXT_VERSION !== undefined ? { extVersion: EXT_VERSION } : {}),
        };
      case "status": {
        const id = msgIdOf(req);
        if (id.error) return fail(id.error);
        if (id.id === undefined) return { v: V, ok: true, ...status() };
        const got = g.accepted.get(id.id);
        const msg = got ? { id: id.id, accepted: true, ...got } : { id: id.id, accepted: false };
        return { v: V, ok: true, ...status(), msg };
      }
      case "send": {
        const stale = incarnationRefusal(req);
        if (stale) return stale;
        if (g.navMoving) return fail("a previous navigate is still finishing in pi");
        if (g.staleBranch) {
          return fail(
            `branch moved to ${g.staleBranch} after a timed-out navigate; navigate or start a fresh session before sending`,
          );
        }
        const text = str(req, "text");
        if (text === undefined) return fail("send needs a string text");
        const id = msgIdOf(req);
        if (id.error) return fail(id.error);
        const mode = req.mode === "steer" ? "steer" : "followUp";
        // Measured before dispatch: `runs` is the caller's wait baseline,
        // and a run this send starts may settle before the reply is read.
        const before = status();
        // A message sent while idle starts a run; options are only for a busy pi.
        if (g.ctx?.isIdle() ?? g.state === "idle") await g.pi.sendUserMessage(text);
        else await g.pi.sendUserMessage(text, { deliverAs: mode });
        remember(id.id, before.runs);
        return { v: V, ok: true, ...before };
      }
      case "fresh":
        return fresh(req);
      case "command":
        return command(req);
      case "navigate":
        return navigate(req);
      case "model":
        return model(req);
      case "wait":
        if ("incarnation" in req && req.incarnation !== g.incarnation) {
          return { ...fail(INCARNATION_MISMATCH), incarnation: g.incarnation };
        }
        return wait(
          num(req, "afterRuns"),
          num(req, "timeoutMs"),
          conn,
          req.returnOnBlocked === true,
        );
      case "abort":
        if (!g.ctx) return fail("no pi context yet");
        {
          // The run may have settled since the caller's status probe.
          const wasBusy = !g.ctx.isIdle();
          if (wasBusy) g.ctx.abort();
          return { v: V, ok: true, state: g.state, wasBusy };
        }
      case "interrupt":
        return interrupt(req, conn);
      default:
        return { ...fail(`${UNKNOWN_OP_PREFIX}${String(req.op)}`), ops: [...CTL_OPS] };
    }
  }

  /**
   * Abort a busy turn, wait for its settle, then send `text` as a new run.
   * The waiter is registered before the abort, so a settle that lands at
   * once is not missed. `runs` is read after that settle and before the
   * send: the caller's wait baseline for the new run, not the aborted one.
   */
  async function interrupt(req: Record<string, unknown>, conn: Socket): Promise<Reply> {
    const stale = incarnationRefusal(req);
    if (stale) return stale;
    const text = str(req, "text");
    if (text === undefined) return fail("interrupt needs a string text");
    const id = msgIdOf(req);
    if (id.error) return fail(id.error);
    const wasBusy = !(g.ctx?.isIdle() ?? g.state === "idle");
    const { pending } = status();
    if (wasBusy) {
      if (!g.ctx) return fail("no pi context yet");
      const settled = wait(g.runs, num(req, "timeoutMs"), conn);
      g.ctx.abort();
      const w = await settled;
      if (!w.ok) return w;
    }
    const before = status();
    await g.pi.sendUserMessage(text);
    remember(id.id, before.runs);
    return { v: V, ok: true, ...before, pending, wasBusy };
  }

  const settledRun = () => ({
    lastText: g.lastText,
    ...(g.lastTextTruncated === true ? { lastTextTruncated: true } : {}),
    ...(g.lastError !== undefined ? { lastError: g.lastError } : {}),
    ...(g.sessionFile !== undefined ? { sessionFile: g.sessionFile } : {}),
  });

  /**
   * Resolve once a run past `afterRuns` has settled (any next settle when
   * omitted). With `onBlocked`, an open or opening dialog ends the wait
   * first: `ended: "blocked"`, no settled-run fields, runs unchanged.
   */
  function wait(
    afterRuns: number | undefined,
    timeoutMs: number | undefined,
    conn: Socket,
    onBlocked = false,
  ) {
    if (afterRuns !== undefined && g.runs > afterRuns && g.state === "idle") {
      return Promise.resolve<Reply>({
        v: V,
        ok: true,
        ...status(),
        ...settledRun(),
        ended: "settled",
      });
    }
    const blockedReply = (): Reply => ({ v: V, ok: true, ...status(), ended: "blocked" });
    if (onBlocked && isUiBlocked()) return Promise.resolve(blockedReply());
    return new Promise<Reply>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (r: Reply) => {
        g.waiters.delete(waiter);
        if (timer) clearTimeout(timer);
        conn.off("close", onClose);
        resolve(r);
      };
      // A settle at or below `afterRuns` is not the run asked for: keep waiting.
      const waiter = (why: "settle" | "blocked") => {
        if (why === "blocked") {
          if (onBlocked) done(blockedReply());
          return;
        }
        if (afterRuns !== undefined && g.runs <= afterRuns) return;
        done({ v: V, ok: true, ...status(), ...settledRun(), ended: "settled" });
      };
      const onClose = () => done(fail("client closed"));
      g.waiters.add(waiter);
      conn.on("close", onClose);
      if (timeoutMs !== undefined) timer = setTimeout(() => done(fail("timeout")), timeoutMs);
    });
  }

  /** Created once per process; dispatches to the newest runtime's handle. */
  function onConnection(conn: Socket): void {
    g.conns.add(conn);
    conn.setEncoding("utf8");
    const dec = new LineDecoder();
    let seen = false;
    conn.on("close", () => g.conns.delete(conn));
    conn.on("error", () => {});
    conn.on("data", (chunk: string) => {
      const line = dec.push(chunk)[0];
      if (line === undefined || seen) return;
      seen = true; // one request per connection
      let req: unknown;
      try {
        req = JSON.parse(line);
      } catch {
        conn.end(encode(fail("bad json")));
        return;
      }
      if (typeof req !== "object" || req === null) {
        conn.end(encode(fail("request must be an object")));
        return;
      }
      g.handle(req as Record<string, unknown>, conn).then(
        (r) => {
          if (!conn.destroyed) conn.end(encode(r));
        },
        (e: unknown) => {
          if (!conn.destroyed) conn.end(encode(fail(e instanceof Error ? e.message : String(e))));
        },
      );
    });
  }

  /**
   * Bind the socket unless another pi already serves it. A nested pi (a
   * probe or `pi -p` run inside an agent's pane) inherits MU_CTL_SOCK; it
   * must leave the agent's socket alone, not unlink and take it.
   */
  async function bind(): Promise<void> {
    mkdirSync(dirname(sockPath), { recursive: true, mode: 0o700 });
    if (await socketIsLive(sockPath)) {
      g.nested = true;
      process.stderr.write(
        `mu: control socket ${sockPath} is served by another pi; nested pi: mu agent features off\n`,
      );
      return;
    }
    rmSync(sockPath, { force: true });
    // Listen on a private name, then hard-link it into place. libuv unlinks
    // the name a server listened on when it closes, so the public path must
    // never be that name: closing would delete whatever file sits there by
    // then. link() also fails on an existing path, so a racing pi keeps it.
    const tmp = join(dirname(sockPath), `.${process.pid.toString(36)}${(++bindSeq).toString(36)}`);
    rmSync(tmp, { force: true });
    const s = createServer(onConnection);
    await new Promise<void>((resolve, reject) => {
      s.once("error", reject);
      s.listen(tmp, () => {
        s.off("error", reject);
        resolve();
      });
    });
    chmodSync(tmp, 0o600);
    try {
      linkSync(tmp, sockPath);
    } catch (e) {
      s.close();
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      g.nested = true;
      process.stderr.write(
        `mu: control socket ${sockPath} was taken by another pi; nested pi: mu agent features off\n`,
      );
      return;
    } finally {
      rmSync(tmp, { force: true });
    }
    g.server = s;
    g.ino = inodeOf(sockPath);
    g.nested = false;
  }

  pi.on("session_start", async (e, c) => {
    g.ctx = c;
    if (reasonOf(e) === "reload" && g.command?.name === "reload") g.command.reloaded = true;
    const s = g.server;
    if (s) {
      // A new/resumed session keeps the same socket, while the path is ours.
      if (g.ino !== undefined && inodeOf(sockPath) === g.ino) {
        claimPane(!headless(c));
        return;
      }
      // Orphaned: the file was deleted or replaced under a live server.
      // Stop accepting on the dead inode (open connections finish) and rebind.
      g.server = undefined;
      g.ino = undefined;
      s.close();
    }
    await bind();
    // `@mu_pending` follows the socket: the pi serving it owns the pane; a
    // nested pi (`pi -p` here) leaves the parent's count alone.
    claimPane(g.nested !== true && !headless(c));
  });

  pi.on("session_shutdown", async (e) => {
    // Session replacement (new / resume / fork / reload) keeps the socket
    // and its connections: an in-flight fresh is answered by the next
    // runtime. Only quit (or an unknown reason) tears the server down.
    const reason = reasonOf(e);
    if (reason === "new" || reason === "resume" || reason === "fork" || reason === "reload") {
      g.ctx = undefined; // the old runtime's ctx is stale; the next session_start sets a fresh one
      return;
    }
    const s = g.server;
    const ino = g.ino;
    g.server = undefined;
    g.ino = undefined;
    map.delete(sockPath);
    if (!s) return;
    g.waiters.clear();
    settleFresh(fail("pi is shutting down"));
    settleCommand(fail("pi is shutting down"));
    settleNavigate(fail("pi is shutting down"));
    for (const c of g.conns) c.destroy();
    await new Promise<void>((resolve) => s.close(() => resolve()));
    // Unlink only the file this process bound: another pi may own the path now.
    if (ino !== undefined && inodeOf(sockPath) === ino) rmSync(sockPath, { force: true });
  });

  return () => g.nested === true;
}
