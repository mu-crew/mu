// Doctor check helpers shared by `mu doctor` (src/cli/doctor.ts): the check
// row shape, the murmur / pi-extension / ctl-socket probes and the version
// helpers behind them, and the `lease-job` hint (a lease reservation whose
// agent is gone).

import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { murmurAvailable, UNKNOWN_REASON } from "./agent-state.js";
import { leaseJobFile, stopFailedPath } from "./agents/lease-carrier.js";
import type { AgentRow } from "./agents.js";
import type { CarrierLaunch } from "./carrier-jobs.js";
import { piOnHooks, servesCtl } from "./channels/index.js";
import { type CtlProbe, ctlProbe } from "./ctl/client.js";
import { ctlSocketPath } from "./ctl/path.js";
import { CTL_OPS } from "./ctl/protocol.js";
import type { Db } from "./db.js";
import { hostProfileReferences, muleLeaseTemplateHosts } from "./hosts.js";
import { goneReservations, readStopFailed } from "./leftovers.js";

/** A hint about switching, not a host probe. `blocked` refers to records, not link health. */
export function muleProfileMigrations(db: Db) {
  return muleLeaseTemplateHosts(db).map((host) => {
    const blockers = hostProfileReferences(db, host);
    return {
      host,
      blocked: blockers.length > 0,
      blockers,
      steps: [
        `Pause new spawns on ${host} in every workstream. Save the original host add command (see mu host show ${host}).`,
        `Before switching, register or refresh the mule plugin and verify mule targets the same host under the name ${host}.`,
        "Let active work finish. For each worktree run mu agent collect <name> -w <workstream>. Then run mu agent close <name> -w <workstream> (preview, then --if), including for reaped jobs. Use --recovery <agent id> for a specific recovery record.",
        `Do not remove ${host} while draining: a worktree reaped without its profile cannot pin the original link.`,
        `Only once drained: mu host add ${host} --plugin mule --replace with the original --fetch, --repo and --max-sessions values (--replace keeps the old profile if the add is refused; never mu host rm first). Run mu host check ${host} before spawning.`,
        "If the plugin check fails before any new work starts, restore the original profile byte-for-byte with its original mu host add command and --replace.",
      ],
    };
  });
}

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  /** Short, stable identifier — the row label. */
  name: string;
  status: DoctorStatus;
  /** Free-form prose for the row's right-hand column. */
  detail: string;
}

function resolveExecutable(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      // Keep scanning PATH.
    }
  }
  return null;
}

function murmurVersion(executable: string): string | null {
  let dir = dirname(executable);
  const root = parse(dir).root;
  while (dir !== root) {
    const packagePath = join(dir, "package.json");
    if (existsSync(packagePath)) {
      try {
        const pkg: unknown = JSON.parse(readFileSync(packagePath, "utf8"));
        if (
          typeof pkg === "object" &&
          pkg !== null &&
          "name" in pkg &&
          pkg.name === "@mu-crew/murmur" &&
          "version" in pkg &&
          typeof pkg.version === "string"
        ) {
          return pkg.version;
        }
      } catch {
        // An unrelated or unreadable package.json does not end the walk.
      }
    }
    dir = dirname(dir);
  }
  return null;
}

function olderThanMurmurOne(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match !== null && Number(match[1]) < 1;
}

/** Detail of the murmur row when murmur is absent but pi agents are
 *  covered by the mu extension's control socket. */
export const MURMUR_NOT_NEEDED_DETAIL =
  "not needed for pi agents (mu extension); used for other CLIs";

/**
 * The agent-state source row. Shared by the TUI card and `mu doctor`.
 * `muExtOk`: a pi agent's live hello answered (never a file on disk), so
 * pi agents report state over their control socket and a missing murmur only affects other CLIs.
 */
export function murmurDoctorCheck(
  agentStateSource: "murmur" | "rex" | "vtmux",
  opts: { muExtOk?: boolean; vtmuxProgramStatus?: boolean } = {},
): DoctorCheck {
  if (agentStateSource === "vtmux") {
    return opts.vtmuxProgramStatus === true
      ? {
          name: "murmur",
          status: "ok",
          detail: "agent state from vtmux (OSC 7501)",
        }
      : {
          name: "murmur",
          status: "warn",
          detail:
            "vtmux-program-status is off: agent state shows unknown (set -g vtmux-program-status on)",
        };
  }
  if (agentStateSource !== "murmur") {
    return { name: "murmur", status: "ok", detail: `agent state from ${agentStateSource}` };
  }

  const executable = resolveExecutable("murmur");
  if (opts.muExtOk === true && (executable === null || !murmurAvailable())) {
    return { name: "murmur", status: "ok", detail: MURMUR_NOT_NEEDED_DETAIL };
  }
  if (executable === null) {
    return {
      name: "murmur",
      status: "warn",
      detail: `${UNKNOWN_REASON.murmurMissing}: agent state shows unknown`,
    };
  }
  const version = murmurVersion(executable);
  if (version !== null && olderThanMurmurOne(version)) {
    return {
      name: "murmur",
      status: "warn",
      detail:
        opts.muExtOk === true
          ? `murmur ${version} is older than 1.0.0; idle/stall timing unknown for non-pi CLIs (pi agents use ctl)`
          : `murmur ${version} is older than 1.0.0; @murmur_pane_since missing, idle/stall timing unknown`,
    };
  }
  return {
    name: "murmur",
    status: "ok",
    detail: version === null ? "agent state from murmur" : `agent state from murmur ${version}`,
  };
}

/**
 * OSC 7501 prerequisite check for the `hooks` channel (spec Unit 6): Rex and vtmux
 * (>= 3.8-rc3 with `vtmux-program-status on`) carry OSC 7501; stock tmux does not.
 */
export function hooksOscDoctorCheck(
  health: { name: string; vtmux?: { version: string; programStatus: boolean } } | undefined,
): DoctorCheck {
  if (health === undefined) {
    return { name: "osc 7501", status: "warn", detail: "no multiplexer detected" };
  }
  if (health.name === "rex") {
    return { name: "osc 7501", status: "ok", detail: "Rex program_status" };
  }
  if (health.vtmux !== undefined) {
    return health.vtmux.programStatus
      ? {
          name: "osc 7501",
          status: "ok",
          detail: `vtmux ${health.vtmux.version} (vtmux-program-status on)`,
        }
      : {
          name: "osc 7501",
          status: "warn",
          detail:
            "vtmux-program-status is off: hooks channel needs `set -g vtmux-program-status on`",
        };
  }
  return {
    name: "osc 7501",
    status: "warn",
    detail:
      "stock tmux lacks OSC 7501: hooks channel requires vtmux (>= 3.8-rc3, vtmux-program-status on) or Rex",
  };
}

/** What to run when no live extension answers: the package is the only install path. */
export const INSTALL_ADVICE = "pi install npm:@mu-crew/mu, then restart pi";

/**
 * A pi agent on ctl answered hello: the only proof the extension is loaded,
 * and that pi's state does not need murmur. Never while a pi runs on the
 * `hooks` fallback (spec D15): its hello answers too, but every verb on it
 * reads murmur's pane inbox, so murmur stays needed for pi.
 */
export function extensionLive(reports: readonly AgentCtlReport[]): boolean {
  if (reports.some((r) => r.hooksFallback === true)) return false;
  return reports.some((r) => r.probe === "ok");
}

/**
 * The "mu ext" row, from the live ctl probes of the pi agents `mu doctor`
 * just asked (hello's extVersion / ops / features). Never inferred from a
 * file on disk. With no agent to ask the extension is UNKNOWN, not
 * missing, and the row stays ok: a fresh install must not warn. hello
 * cannot prove a skill was loaded, so there is no skill row.
 */
export function ctlExtensionDoctorCheck(reports: readonly AgentCtlReport[]): DoctorCheck {
  const live = reports.find((r) => r.probe === "ok");
  if (live) {
    const features = live.features?.length ? `; ${live.features.join(", ")}` : "";
    const ops = live.opCount === undefined ? "" : `, ${live.opCount} ops`;
    return {
      name: "mu ext",
      status: "ok",
      detail: `${live.extVersion ?? "from source"} (ctl${ops}${features})`,
    };
  }
  if (reports.length === 0) {
    return {
      name: "mu ext",
      status: "ok",
      detail: `unknown: no mu-managed pi agent running to ask — standalone pi sessions are not probed (${INSTALL_ADVICE})`,
    };
  }
  return { name: "mu ext", status: "warn", detail: `no pi agent answered: ${INSTALL_ADVICE}` };
}

/** Per-agent probe budget for the doctor "ctl" row. */
export const DOCTOR_CTL_TIMEOUT_MS = 500;

export interface AgentCtlReport {
  workstream: string;
  agent: string;
  socket: string;
  probe: CtlProbe["kind"];
  /** A pi on the `hooks` fallback (spec D15): it serves ctl for doctor, but its state is murmur's. */
  hooksFallback?: true;
  /** ok probes: the mu version the agent's extension was built from. */
  extVersion?: string;
  /** ok probes whose extension is older than the installed mu, or lacks ops. */
  outdated?: boolean;
  /** ok probes: how many ops hello lists. */
  opCount?: number;
  /** ok probes: the optional features hello lists. */
  features?: string[];
  /** ok probes: protocol ops (CTL_OPS) the extension's hello does not list. */
  missingOps?: string[];
  /** Outdated probes: how `/reload` reaches it. "ctl" when the extension
   *  serves op command, else "respawn" (mu cannot reload it). */
  reloadVia?: "ctl" | "respawn";
}

/**
 * The installed mu version, from the package.json one directory above
 * this module (src/ in source mode, dist/ when bundled). Null if unreadable.
 */
export function installedMuVersion(): string | null {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
    const v =
      typeof pkg === "object" && pkg !== null ? (pkg as { version?: unknown }).version : null;
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

/** a < b on the numeric major.minor.patch prefix; false when either is unparsable. */
export function versionOlder(a: string, b: string): boolean {
  const pa = /^(\d+)\.(\d+)\.(\d+)/.exec(a);
  const pb = /^(\d+)\.(\d+)\.(\d+)/.exec(b);
  if (!pa || !pb) return false;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d < 0;
  }
  return false;
}

/**
 * Is an ok probe's extension older than the installed mu? An extension
 * without `ops` in hello predates version reporting, so it is older. One
 * with ops but no extVersion runs from source (tests, dev): not flagged.
 * Missing ops are checked separately (`probeMissingOps`), because a pi that
 * loaded the extension before an op landed reports the SAME version.
 */
function probeOutdated(probe: CtlProbe, installed: string | null): boolean {
  if (probe.kind !== "ok") return false;
  if (probe.ops === undefined) return true;
  if (probe.extVersion === undefined || installed === null) return false;
  return versionOlder(probe.extVersion, installed);
}

/** CTL_OPS entries an ok probe's hello does not list; [] when it predates ops. */
function probeMissingOps(probe: CtlProbe): string[] {
  if (probe.kind !== "ok" || probe.ops === undefined) return [];
  const served = new Set<string>(probe.ops);
  return CTL_OPS.filter((op) => !served.has(op));
}

/**
 * The "ctl" row: probe the control socket of every agent that runs pi
 * (per `servesCtl`: every `ctl` agent, by the rule send, state and abort
 * use, and a pi on the `hooks` fallback, whose extension still serves ctl
 * for doctor, spec D15). `stateDir`
 * roots the derived socket path like spawn's (the DB's directory); it
 * defaults to ctlSocketPath's env-derived base. Probes run in
 * parallel, each bounded by `timeoutMs`. Async, so `mu doctor` only:
 * the TUI's per-tick summary stays synchronous and socket-free.
 */
export async function ctlSocketsDoctorCheck(
  agents: readonly AgentRow[],
  opts: { timeoutMs?: number; installedVersion?: string | null; stateDir?: string } = {},
): Promise<{ check: DoctorCheck; agents: AgentCtlReport[] }> {
  const timeoutMs = opts.timeoutMs ?? DOCTOR_CTL_TIMEOUT_MS;
  const installed =
    opts.installedVersion !== undefined ? opts.installedVersion : installedMuVersion();
  const piAgents = agents
    .map((a) => ({ a, socket: ctlSocketPath(a.workstreamName, a.name, opts.stateDir) }))
    .filter(({ a, socket }) => servesCtl(a, socket));
  const reports = await Promise.all(
    piAgents.map(async ({ a, socket }): Promise<AgentCtlReport> => {
      const probe = await ctlProbe(socket, timeoutMs);
      const older = probeOutdated(probe, installed);
      const missingOps = probeMissingOps(probe);
      return {
        workstream: a.workstreamName,
        agent: a.name,
        socket,
        probe: probe.kind,
        ...(piOnHooks(a) ? { hooksFallback: true as const } : {}),
        ...(probe.kind === "ok" && probe.extVersion !== undefined
          ? { extVersion: probe.extVersion }
          : {}),
        ...(probe.kind === "ok" && probe.ops !== undefined ? { opCount: probe.ops.length } : {}),
        ...(probe.kind === "ok" && probe.features !== undefined
          ? { features: probe.features }
          : {}),
        ...(older || missingOps.length > 0
          ? {
              outdated: true,
              reloadVia: probe.kind === "ok" && probe.ops?.includes("command") ? "ctl" : "respawn",
            }
          : {}),
        ...(missingOps.length > 0 ? { missingOps } : {}),
      };
    }),
  );
  const bad = reports.filter((r) => r.probe !== "ok" || r.outdated);
  const describe = (r: AgentCtlReport): string => {
    const who = `${r.workstream}/${r.agent}`;
    if (!r.outdated) return `${who}: ${r.probe}`;
    if (r.missingOps && !(r.extVersion && installed && versionOlder(r.extVersion, installed)))
      return `${who}: extension lacks ops: ${r.missingOps.join(", ")}`;
    return `${who}: extension ${r.extVersion ?? "(unknown)"} older than installed ${installed ?? "mu"}`;
  };
  let check: DoctorCheck;
  if (reports.length === 0) {
    check = {
      name: "ctl",
      status: "ok",
      detail: "no mu-managed pi agents (standalone pi sessions have no ctl socket)",
    };
  } else if (bad.length === 0) {
    check = {
      name: "ctl",
      status: "ok",
      detail: `${reports.length}/${reports.length} pi agents reachable`,
    };
  } else {
    check = {
      name: "ctl",
      status: "warn",
      detail: bad.map(describe).join(", "),
    };
  }
  return { check, agents: reports };
}

/**
 * A `carrier_jobs` reservation whose agent is gone (its row deleted: a close that
 * refused at the stop, reconcile, teardown, a raw delete) or was never bound (a spawn
 * that died before finalize). A HINT, never a fail: a job that ended normally leaves
 * one until the next close, and that is ordinary. `close` is the command that stops it.
 */
export interface LeaseJobHint {
  workstream: string;
  name: string;
  host: string;
  /** The handle, or null when the carrier never published one (the close refuses then; see `--abandon-job`). */
  job: string | null;
  launch: CarrierLaunch;
  /** The incarnation it was bound to; null when finalize never ran. */
  agentId: number | null;
  reason: string | null;
  /** The path of the job's stop-failure record (its full line), when one is there. */
  stopFailed: string | null;
  close: string;
}

/** Every reservation whose agent is gone or never bound (doctor's `lease-job` hint). Read only. */
export function leaseJobHints(db: Db): LeaseJobHint[] {
  return goneReservations(db).map((j) => {
    const jobFile = leaseJobFile(db, j.workstream, j.name);
    const failed = j.job !== null && readStopFailed(jobFile, j.job) !== null ? j.job : null;
    return {
      workstream: j.workstream,
      name: j.name,
      host: j.host,
      job: j.job,
      launch: j.launch,
      agentId: j.agentId,
      reason: j.reason,
      stopFailed: failed === null ? null : stopFailedPath(jobFile, failed),
      close: `mu agent close ${j.name} -w ${j.workstream}`,
    };
  });
}

/** One line per hint, for the human doctor. */
export function leaseJobHintLine(h: LeaseJobHint): string {
  const what =
    h.job !== null
      ? `job ${h.job}`
      : `no job handle (launch ${h.launch}${h.reason === null ? "" : `, ${h.reason}`})`;
  const failed = h.stopFailed === null ? "" : `, its stop failed (see ${h.stopFailed})`;
  return `${h.workstream}/${h.name} on ${h.host}: ${what}, agent ${h.agentId === null ? "never bound" : "gone"}${failed}: ${h.close}`;
}
