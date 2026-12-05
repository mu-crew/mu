/**
 * Running `mu` from the pi extensions: the runner seam (tests inject a fake)
 * and the reading of its one `--json` envelope. Pure plumbing, shared by the
 * delegate tools and the nudges.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { helperPath } from "../src/helper-path.js";
import { resolveProvenance } from "../src/provenance-env.js";

export type MuResult = { code: number; stdout: string; stderr: string };
/** Per-call options. `env` is merged over this process's env for that child only
 *  (undefined deletes a key). `drainMs` bounds how long an aborted child (SIGTERM'd,
 *  its final document kept: a `mu wait` snapshot) may run before SIGKILL; default 10 s. */
export type MuRunOpts = { env?: Record<string, string | undefined>; drainMs?: number };
/** Runs `mu <args>`. The test seam: tests inject a fake. */
export type MuRunner = (
  args: readonly string[],
  signal?: AbortSignal,
  /** Written to the child's stdin (a `--text -` argument reads it). */
  stdin?: string,
  opts?: MuRunOpts,
) => Promise<MuResult>;

function childEnv(over: MuRunOpts["env"]): NodeJS.ProcessEnv | undefined {
  if (over === undefined) return undefined;
  const env = { ...process.env };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/**
 * The program that runs the bundled CLI. Under Node it is this process's own
 * binary. Under Bun it is `MU_NODE` or `node` from PATH: there `process.execPath` is the host
 * app (pi built as a single-file Bun executable), so running it would start
 * another pi that loads this extension and waits, and the turn hangs. Bun could
 * not run the CLI anyway: it loads better-sqlite3's native addon.
 */
export function cliInterpreter(
  bunVersion: string | undefined = (process.versions as Record<string, string | undefined>).bun,
  execPath: string = process.execPath,
): string {
  return bunVersion === undefined ? execPath : process.env.MU_NODE?.trim() || "node";
}

/** The running pi session, as its ctx's sessionManager exposes it. */
export type ActorSessionManager = {
  getSessionId?: () => string;
  getSessionFile?: () => string | undefined;
};

/**
 * The provenance env of a mu child run on behalf of this pi session:
 * `MU_ACTOR_SESSION` (`pi:<id>`) and `MU_ACTOR_ANCHOR` (the latest assistant
 * entry of the session file, read now), both empty when unknown. pi exports
 * `PI_SESSION_ID` only to its bash tool, so without this a mu the extension
 * runs records no session. Set as `MU_ACTOR_*`, never `PI_SESSION_ID`: that one
 * also names the caller of delegate calls and waits. Empty, not absent, so an
 * inherited stale value never wins. An empty `MU_ACTOR_*` falls through (`||`)
 * to `PI_SESSION_ID` / `PI_SESSION_FILE`, which this process inherited from
 * whoever started pi (a parent pi's bash tool), so both are unset: an unknown
 * session records none, never the parent's. A call that names its caller passes
 * `PI_SESSION_ID` in its own `opts.env`, which wins.
 */
export function actorEnv(sm: ActorSessionManager | undefined): Record<string, string | undefined> {
  let id: string | undefined;
  let file: string | undefined;
  try {
    id = sm?.getSessionId?.() || undefined;
    file = sm?.getSessionFile?.() || undefined;
  } catch {
    // a stale ctx throws after session replacement
  }
  const prov = resolveProvenance({
    ...(id ? { PI_SESSION_ID: id } : {}),
    ...(file ? { PI_SESSION_FILE: file } : {}),
  });
  return {
    MU_ACTOR_SESSION: prov.actorSession ?? "",
    MU_ACTOR_ANCHOR: prov.actorAnchor ?? "",
    PI_SESSION_ID: undefined,
    PI_SESSION_FILE: undefined,
  };
}

/** `run` with the current pi session's provenance env under each call's own
 *  `opts.env` (an explicit key wins). No session yet: `run` unchanged. */
export function withActor(run: MuRunner, session: () => ActorSessionManager | undefined): MuRunner {
  return (args, signal, stdin, opts) => {
    const sm = session();
    if (sm === undefined) return run(args, signal, stdin, opts);
    return run(args, signal, stdin, { ...opts, env: { ...actorEnv(sm), ...opts?.env } });
  };
}

/** The CLI this extension ships with (dist/cli.js next to dist/extension/), else `mu` on PATH. */
export function defaultRunner(): MuRunner {
  let cli: string | undefined;
  try {
    const p = fileURLToPath(new URL("../cli.js", import.meta.url));
    if (existsSync(p)) cli = p;
  } catch {
    // not a file: URL; use PATH
  }
  return (args, signal, stdin, opts) =>
    cli
      ? runChild(cliInterpreter(), [cli, ...args], signal, stdin, opts)
      : runChild("mu", args, signal, stdin, opts);
}

/** How long an aborted mu gets to exit (a spawn rolls back its worktree; a wait prints its snapshot) before SIGKILL. */
const ABORT_GRACE_MS = 10_000;

/**
 * Run one child. The ONE terminate path: an abort sends SIGTERM and resolves
 * only once the child has EXITED, with its final stdout kept. mu rolls back on
 * SIGTERM, and a caller told "cancelled" while that runs would report a spawn
 * gone that is still removing its pane and worktree. SIGKILL follows after
 * `opts.drainMs` (default ABORT_GRACE_MS).
 */
export function runChild(
  cmd: string,
  argv: readonly string[],
  signal?: AbortSignal,
  stdin?: string,
  opts: MuRunOpts = {},
): Promise<MuResult> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const env = childEnv(opts.env);
    let executable: string;
    try {
      executable = helperPath(cmd, undefined, env);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const hint =
        cmd === "node" && (err as NodeJS.ErrnoException).code === "ENOENT"
          ? "\nAsk the user to restart Pi with Node on PATH, or set MU_NODE to the absolute path of a Node executable before launching Pi. Setting it in a tool shell will not fix this session."
          : "";
      resolve({ code: 1, stdout: "", stderr: message + hint });
      return;
    }
    const child = execFile(
      executable,
      [...argv],
      { maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}) },
      (err, stdout, stderr) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const code = err ? (typeof err.code === "number" ? err.code : err.signal ? 143 : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr || err?.message || "") });
      },
    );
    function onAbort(): void {
      child.kill("SIGTERM");
      timer = setTimeout(() => child.kill("SIGKILL"), opts.drainMs ?? ABORT_GRACE_MS);
    }
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    if (stdin !== undefined) {
      child.stdin?.on("error", () => {}); // the child may exit before it reads
      child.stdin?.end(stdin);
    }
  });
}

/** A `mu --json` stdout as one object: the envelope's `data` on success, its
 *  partial `data` plus `error`/`message` on failure; undefined when it is not
 *  an envelope. */
export function parseEnvelope(stdout: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(stdout) as Record<string, unknown> | null;
    if (typeof v !== "object" || v === null || typeof v.ok !== "boolean") return undefined;
    const data =
      typeof v.data === "object" && v.data !== null ? (v.data as Record<string, unknown>) : {};
    return v.ok ? data : { ...data, error: v.error, message: v.message };
  } catch {
    return undefined;
  }
}

/** A `mu --json` stdout as its `data`, only when it is a SUCCESS envelope
 *  (`ok:true`). A failure's partial data is not a success: a destructive
 *  call that acts on a read must use this, never `parseEnvelope`. */
export function parseOkEnvelope(stdout: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(stdout) as Record<string, unknown> | null;
    if (typeof v !== "object" || v === null || v.ok !== true) return undefined;
    return typeof v.data === "object" && v.data !== null
      ? (v.data as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
