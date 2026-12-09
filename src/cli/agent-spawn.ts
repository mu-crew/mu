// mu — `mu agent spawn`: taskless, `--task` (one journaled attempt) and the
// tagged spawn (`--action-id`, one action receipt: src/agents/action-spawn.ts).
// Split from src/cli/agents.ts, which was past its cap.

import type { Command } from "commander";
import { agentToOutput, workstreamIdOf } from "../agent-output.js";
import { spawnTagged, type TaggedSpawnOutcome } from "../agents/action-spawn.js";
import { isCommandGate } from "../agents/spawn.js";
import {
  AgentCtlUnreachableError,
  AgentSendIndeterminateError,
  GENERATED_BRIEF_AUTHOR,
  getAgent,
  resolveCliCommand,
  resolveCliCommandWithSource,
  type SendChannel,
  type SpawnedAgent,
  sendToAgent,
  spawnAgent,
  spawnForTask,
} from "../agents.js";
import { channelNamed } from "../channels/index.js";
import {
  CliExitError,
  classifyError,
  emitJson,
  handle,
  JSON_OPT,
  resolveWorkstream,
  UsageError,
  WORKSTREAM_OPT,
} from "../cli.js";
import type { Db } from "../db.js";
import { harnessOfCli } from "../harnesses.js";
import { remoteLoopHost } from "../hosts.js";
import { agentAttachTarget } from "../jobs/view.js";
import { say } from "../messages.js";
import { activeMux, attachShellLine } from "../mux.js";
import { pc } from "../output.js";
import { buildTaskBrief, pinnedNotes, TaskBriefMissingError } from "../task-brief.js";
import { getTask, getTaskNote } from "../tasks/queries.js";
import { actionContextOf, addActionOptions, runTagged } from "./action-flags.js";
import { setNextOutcome } from "./handle.js";
import { readStdinText, STDIN_ARG } from "./stdin.js";
import { installWaitSignals, type WaitSignals } from "./wait.js";
import { armSend, taskRef } from "./wait-arm.js";

interface SpawnOpts {
  cli?: string;
  command?: string;
  tab?: string;
  role?: string;
  cwd?: string;
  workstream?: string;
  worktree?: boolean;
  from?: string;
  fromRemote?: string;
  root?: string;
  /** commander's `--no-ctl` negation: false skips the ctl handshake. */
  ctl?: boolean;
  /** Take the next free name when `<name>` is taken. */
  nextFree?: boolean;
  /** Run on this host profile (`mu host add`): the pane runs its shell template. */
  host?: string;
  mule?: string;
  /** Send this text once the agent is up (`-` reads stdin). */
  send?: string;
  /** Bind the spawn to this task: claim it for the new agent and send the text as its brief (default text: the task's brief). */
  task?: string;
  /** With `--task`: the attempt's name (default: the task id). Replays of a name never send twice. */
  attempt?: string;
  /** Passed to the harness through its row's model flag (spec D17). */
  model?: string;
  json?: boolean;
  signal?: AbortSignal;
  /** The action flags (src/cli/action-flags.ts): a tagged spawn. */
  actionId?: string;
  initiator?: string;
  onBehalfOf?: string;
  actionOrigin?: string;
}
// --from / --from-remote / --root only mean something with --worktree; refuse a stray one
// before any side effect rather than silently ignoring it.
function assertWorktreeFlags(opts: SpawnOpts): void {
  if (opts.fromRemote !== undefined) {
    if (opts.from !== undefined) throw new UsageError(say("agent.spawn_from_conflict"));
    const remoteWorktree = opts.mule !== undefined || (opts.host !== undefined && opts.worktree);
    if (!remoteWorktree) throw new UsageError(say("agent.spawn_from_remote_needs_remote_worktree"));
  }
  if (opts.worktree || opts.mule !== undefined) {
    if (opts.cwd !== undefined) {
      throw new UsageError(say("agent.spawn_cwd_worktree"));
    }
    return;
  }
  for (const flag of ["from", "root"] as const) {
    // With --host, --root alone names the remote repo the agent starts in.
    if (flag === "root" && opts.host !== undefined) continue;
    if (opts[flag] !== undefined) throw new UsageError(say("agent.spawn_needs_worktree", flag));
  }
}

// A remote command gate runs one command and reports its exit: it takes no
// brief, task or worktree. Refused before any effect (stdin read included).
function assertGateFlags(opts: SpawnOpts): void {
  if (!isCommandGate(opts)) return;
  for (const flag of ["task", "send", "attempt", "model"] as const) {
    if (opts[flag] !== undefined) {
      throw new UsageError(say("agent.spawn_gate_flag", flag));
    }
  }
  if (opts.worktree) {
    throw new UsageError(say("agent.spawn_gate_worktree"));
  }
}

// `--model` goes through a harness row's model flag: a CLI outside the blessed
// five has none, so the model would be dropped without a word (spec D17).
function assertModelFlag(opts: SpawnOpts): void {
  if (opts.model === undefined || isCommandGate(opts)) return;
  const cli = opts.cli ?? "pi";
  const command = opts.command ?? (opts.host !== undefined ? cli : resolveCliCommand(cli));
  if (harnessOfCli(cli, command) === undefined) {
    throw new UsageError(say("agent.spawn_model_unknown_cli", cli));
  }
}

/** A spawn warning: into the --json document's `warnings`, else one stderr line. */
function pushWarning(warnings: string[], line: string, json: boolean | undefined): void {
  warnings.push(line);
  if (!json) console.error(pc.yellow(`warning: ${line}`));
}

export async function cmdSpawn(
  db: Db,
  rawName: string,
  opts: SpawnOpts,
  sig?: WaitSignals,
): Promise<void> {
  try {
    await spawnOnce(db, rawName, { ...opts, ...(sig ? { signal: sig.signal } : {}) });
  } catch (err) {
    // SIGINT/SIGTERM rolled the spawn back (pane, row, worktree, git child).
    const which = sig?.which();
    if (which === undefined) throw err;
    const message = `${which} during spawn of ${rawName}: rolled back (${err instanceof Error ? err.message : String(err)})`;
    if (!opts.json) console.error(message);
    throw new CliExitError(
      which === "SIGTERM" ? 143 : 130,
      opts.json ? { error: "SpawnInterruptedError", message } : undefined,
    );
  }
}

/** What `--task` sends when `--send` is absent: the task's brief (as `mu task auto` builds it), or,
 *  with no brief note, one line from its title (a `--host` spawn refuses instead: see below). That line carries no footer: it is pinned as the brief. */
function taskBriefText(
  db: Db,
  workstream: string,
  task: string,
  host?: string,
): { text: string; generated: boolean } {
  try {
    // A --host worker has no mu DB: a generated fallback pinned by an earlier local spawn
    // (marked by its author) points at `mu task notes` and is no brief there.
    if (host !== undefined && pinnedFallback(db, workstream, task))
      throw new TaskBriefMissingError(task, workstream, "its brief is a generated fallback");
    return { text: buildTaskBrief(db, workstream, task).text, generated: false };
  } catch (err) {
    if (!(err instanceof TaskBriefMissingError)) throw err;
    if (host !== undefined)
      throw new UsageError(say("agent.spawn_task_remote_nobrief", task, host));
    const title = getTask(db, task, workstream)?.title ?? task;
    return { text: say("agent.spawn_task_default", task, workstream, title), generated: true };
  }
}

/** The task's first brief note is a pinned generated fallback: marked by its author, or (rows
 *  pinned before the marker, under the ordinary actor) equal to the template built from this
 *  task's own id, workstream and title. An authored brief that merely starts alike is not. */
function pinnedFallback(db: Db, workstream: string, task: string): boolean {
  const { briefN } = pinnedNotes(db, workstream, task);
  if (briefN < 1) return false;
  const note = getTaskNote(db, task, workstream, briefN);
  if (note.author === GENERATED_BRIEF_AUTHOR) return true;
  // The title is whatever it was at pin time (a later `task update --title` leaves the note).
  const probe = say("agent.spawn_task_default", task, workstream, "\u0000");
  const [head = "", tail = ""] = probe.split("\u0000");
  return (
    note.content.startsWith(head) &&
    note.content.endsWith(tail) &&
    note.content.length >= head.length + tail.length &&
    !note.content.slice(head.length, note.content.length - tail.length).includes("\n")
  );
}

/** The SDK spawn options of the CLI flags (no prompt, no journal hooks). */
function spawnOptions(name: string, workstream: string, opts: SpawnOpts) {
  return {
    name,
    workstream,
    ...(opts.cli !== undefined ? { cli: opts.cli } : {}),
    ...(opts.command !== undefined ? { command: opts.command } : {}),
    ...(opts.tab !== undefined ? { tab: opts.tab } : {}),
    ...(opts.role !== undefined ? { role: opts.role } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.worktree === true ? { worktree: true } : {}),
    ...(opts.from !== undefined ? { from: opts.from } : {}),
    ...(opts.fromRemote !== undefined ? { fromRemote: opts.fromRemote } : {}),
    ...(opts.root !== undefined ? { root: opts.root } : {}),
    ...(opts.ctl === false ? { ctl: false } : {}),
    ...(opts.nextFree === true ? { nextFree: true } : {}),
    ...(opts.host !== undefined ? { host: opts.host } : {}),
    ...(opts.mule !== undefined ? { mule: opts.mule } : {}),
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  };
}

/**
 * A tagged spawn's report: `actionReceipt` and `replayed` (plus the agent and
 * send of the run that did them). An `unknown` delivery exits 1 with the
 * receipt, never a resend.
 */
function printTagged(db: Db, workstream: string, out: TaggedSpawnOutcome, opts: SpawnOpts): void {
  const r = out.actionReceipt;
  const unknown = r.state === "unknown";
  if (opts.json) {
    const payload = {
      actionReceipt: r,
      replayed: out.replayed,
      ...(out.agent !== undefined
        ? { agent: agentToOutput(out.agent, workstreamIdOf(db, workstream)) }
        : {}),
      ...(r.result?.kind === "spawn" ? { delivery: r.result.delivery } : {}),
    };
    if (unknown) {
      throw new CliExitError(1, {
        error: "AgentSendIndeterminateError",
        message: "delivery unknown; never resent",
        data: payload,
        extra: { actionReceipt: r, replayed: out.replayed, delivery: "unknown" },
      });
    }
    emitJson(payload);
    return;
  }
  const agent = r.result?.kind === "spawn" ? r.result.agent : r.target;
  const what = unknown
    ? pc.yellow("delivery UNKNOWN; never resent")
    : r.result?.kind === "spawn" && r.result.delivery === "sent"
      ? "prompt delivered"
      : "spawned";
  console.log(
    `${out.replayed ? "Replayed" : "Spawned"} ${pc.bold(agent)} (action ${r.context.actionId}): ${what}`,
  );
  if (unknown) throw new CliExitError(1);
}

async function spawnOnce(db: Db, rawName: string, opts: SpawnOpts): Promise<void> {
  assertGateFlags(opts);
  assertModelFlag(opts);
  const actionContext = actionContextOf(opts);
  if (actionContext !== undefined && opts.attempt !== undefined) {
    throw new UsageError("--action-id names the attempt itself; drop --attempt", {
      showHelp: false,
    });
  }
  // Spawn is a create path: the first spawn into a workstream creates it (insertAgent), as
  // `scratch` does. Every other verb refuses an unknown -w.
  const workstream = await resolveWorkstream(opts.workstream);
  if (actionContext !== undefined) {
    assertWorktreeFlags(opts);
    // A tagged spawn's implicit brief is derived only when a new attempt needs it.
    const text =
      opts.send === undefined
        ? undefined
        : opts.send === STDIN_ARG
          ? await readStdinText("send text")
          : opts.send;
    const task = opts.task;
    const out = await runTagged(db, actionContext, () =>
      spawnTagged(db, {
        spawn: { ...spawnOptions(rawName, workstream, opts), actionContext },
        ...(task !== undefined ? { task } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(task !== undefined && text === undefined
          ? { brief: () => taskBriefText(db, workstream, task, opts.host) }
          : {}),
      }),
    );
    return printTagged(db, workstream, out, opts);
  }
  // Read stdin before any side effect: an empty pipe must not leave a pane.
  // `--task` without `--send` sends the task's own brief (what `mu auto` sends).
  let generated = false;
  const sendText =
    opts.send === undefined
      ? opts.task === undefined
        ? undefined
        : (() => {
            const b = taskBriefText(db, workstream, opts.task, opts.host);
            generated = b.generated;
            return b.text;
          })()
      : opts.send === STDIN_ARG
        ? await readStdinText("send text")
        : opts.send;

  assertWorktreeFlags(opts);
  if (opts.attempt !== undefined && opts.task === undefined) {
    throw new UsageError(say("agent.spawn_attempt_task"));
  }
  if (opts.task !== undefined && sendText !== undefined) {
    return cmdSpawnTask(db, rawName, workstream, opts.task, sendText, opts, generated);
  }

  const agent = await spawnAgent(db, {
    ...spawnOptions(rawName, workstream, opts),
    ...(sendText !== undefined ? { firstPrompt: sendText } : {}),
  });
  // --next-free may have picked another name than the one asked for.
  const name = agent.name;
  // A pi agent whose control socket never answered still spawned (the
  // pane is usable by hand), but say so loudly on stderr: every exact
  // send / wait on it will fail until the extension answers.
  // Under --json the warnings ride in the one document (`warnings`), never stderr.
  const warnings: string[] = [];
  if (agent.ctl === "missing" || agent.ctl === "refused") {
    const warn = new AgentCtlUnreachableError(
      name,
      workstream,
      agent.ctlSocket,
      agent.ctl,
      remoteLoopHost(agent),
      agent.ctlPane,
    );
    pushWarning(warnings, warn.message, opts.json);
  }
  if (agent.tagWarning !== undefined) pushWarning(warnings, agent.tagWarning, opts.json);
  // Claude parks at a trust dialog whose default is "No, exit": the Enter
  // that ends a send would quit it. Keep the pane, skip the send, say why.
  const trustSkip = agent.trustDialog === true && sendText !== undefined;
  if (agent.trustDialog === true) {
    const trustWarning = say("agent.spawn_trust_warning", name, trustSkip);
    pushWarning(warnings, trustWarning, opts.json);
  }
  const sent: SpawnSend | undefined = trustSkip
    ? {
        ok: false,
        error: "TrustDialogPending",
        message: "send skipped: Claude's folder-trust dialog is waiting in the pane",
        exitCode: 0,
      }
    : sendText === undefined
      ? undefined
      : agent.firstSend !== undefined
        ? // An at-start plugin kind's job.start delivered it (plugins spec D8): never sent again.
          {
            ok: true,
            sentBytes: Buffer.byteLength(sendText),
            transport: agent.firstSend.transport,
            ...(agent.firstSend.runs !== undefined ? { runs: agent.firstSend.runs } : {}),
            ...(agent.firstSend.msgId !== undefined ? { msgId: agent.firstSend.msgId } : {}),
            ...(agent.firstSend.incarnation !== undefined
              ? { incarnation: agent.firstSend.incarnation }
              : {}),
            delivery: "delivered" as const,
            delivered: true,
          }
        : await spawnSend(db, agent, sendText);
  // A DELIVERED --send owes a wait: arm it for the ACTUAL agent (--next-free may have
  // renamed it), fenced by the runs/incarnation the send measured. Trust-skipped,
  // undelivered and failed or UNKNOWN sends arm nothing.
  if (sent?.ok && sent.delivered) {
    const armed = armSend(
      db,
      { name, workstreamName: workstream },
      { transport: sent.transport, runs: sent.runs, incarnation: sent.incarnation },
    );
    if (armed.warning !== undefined) pushWarning(warnings, armed.warning, opts.json);
  }
  // Resolve the actual command that landed in the pane, so the operator
  // can confirm `--command 'pi-meta --no-solo'` (etc.) took effect.
  // Mirrors the resolution chain in spawnAgent: explicit --command >
  // $MU_<UPPER_CLI>_COMMAND > the cli value itself. 'Spawned ... (pi)'
  // was misleading when --command overrode the binary.
  const resolvedCommand = opts.command ?? resolveCliCommand(agent.cli);
  const commandOverridden = resolvedCommand !== agent.cli;
  // When the override came from an env var (no explicit --command), the success
  // line names it, so a stale $MU_<CLI>_COMMAND is visible without `mu agent show`.
  // An explicit --command is shown via the `(cmd: ...)` suffix below.
  const envSourced =
    opts.command === undefined ? resolveCliCommandWithSource(agent.cli) : undefined;
  // What the spawn owes next: a gate's wait, or the exact wait of a delivered --send.
  if (agent.gateToken != null) {
    setNextOutcome({ kind: "gate-spawned", agent: { name, workstream } });
  } else if (sent?.ok && sent.runs !== undefined) {
    setNextOutcome({
      kind: "sent",
      agent: { name, workstream },
      runs: sent.runs,
      ...(sent.incarnation !== undefined ? { incarnation: sent.incarnation } : {}),
    });
  }
  // The attach line is data (the delegate tool prints it), not a hint. Best effort.
  let attach: string | undefined;
  try {
    const mux = await activeMux();
    attach = attachShellLine(
      await mux.attachCommands({
        ...agentAttachTarget(mux, agent, workstream),
        inside: Boolean(process.env.TMUX),
      }),
    );
  } catch {
    // no attach line
  }
  if (opts.json) {
    const payload = {
      agent: agentToOutput(agent, workstreamIdOf(db, workstream), {
        ctl: agent.ctl,
        ctlSocket: agent.ctlSocket,
        ...(agent.trustDialog === true ? { trustDialog: true } : {}),
      }),
      resolvedCommand,
      commandOverridden,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(agent.launchCommand !== undefined ? { launchCommand: agent.launchCommand } : {}),
      // env-var attribution for machine consumers: present iff the
      // resolution came from $MU_<UPPER_CLI>_COMMAND. Mirrors the
      // human `(via $MU_PI_META_COMMAND)` suffix below.
      ...(envSourced?.resolvedFromEnv ? { resolvedFromEnvVar: envSourced.envVar } : {}),
      ctl: agent.ctl,
      ctlSocket: agent.ctlSocket,
      ...(sent !== undefined ? { send: sent } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(attach !== undefined ? { attach } : {}),
    };
    // A failed --send is ONE failure document: the spawn evidence (the pane is
    // up) rides in `data` with the nested `send.ok:false`, and the delivery
    // receipt (msgId / incarnation / delivery) stays structured beside it.
    if (sent !== undefined && !sent.ok && sent.exitCode !== 0) {
      throw new CliExitError(sent.exitCode, {
        error: sent.error,
        message: sent.message,
        data: payload,
        extra: {
          ...(sent.msgId !== undefined ? { msgId: sent.msgId } : {}),
          ...(sent.incarnation !== undefined ? { incarnation: sent.incarnation } : {}),
          ...(sent.delivery !== undefined ? { delivery: sent.delivery } : {}),
        },
      });
    }
    emitJson(payload);
    return;
  }
  const wsBit = opts.worktree ? pc.dim(" with its own worktree") : "";
  // Three display modes (precedence top-down):
  //   1. --command was explicit       → 'pi (cmd: pi-meta --no-solo)'
  //   2. resolved via env var override → 'pi (via $MU_PI_COMMAND)'
  //   3. bare CLI name on PATH         → 'pi'
  // Env-var attribution is preferred over the generic '(cmd: ...)'
  // suffix because the env-var name is the actionable knob the
  // operator can grep for / unset.
  const cliDisplay =
    opts.command !== undefined
      ? `${agent.cli} ${pc.dim(`(cmd: ${resolvedCommand})`)}`
      : envSourced?.resolvedFromEnv
        ? `${agent.cli} ${pc.dim(`(via $${envSourced.envVar})`)}`
        : agent.cli;
  console.log(
    `Spawned ${pc.bold(agent.name)} (${cliDisplay}) in window ${pc.bold(agent.tab ?? agent.name)} of ${pc.bold(`mu-${workstream}`)}, pane ${pc.dim(agent.paneId)}${wsBit}`,
  );
  if (agent.cwd !== null) console.log(pc.dim(`  cwd: ${agent.cwd}`));
  console.log(pc.dim(`  ctl: ${agent.ctl} (${agent.ctlSocket})`));
  if (sent?.ok) {
    const runs = sent.runs !== undefined ? `, runs ${sent.runs}` : "";
    console.log(pc.dim(`  sent ${sent.sentBytes} bytes (via ${sent.transport}${runs})`));
  } else if (sent !== undefined) {
    console.error(
      sent.exitCode === 0
        ? pc.yellow(`warning: ${sent.message}`)
        : pc.red(`error: --send failed: ${sent.message}`),
    );
  }
  if (attach !== undefined) console.log(pc.dim(`  attach: ${attach}`));
  if (sent !== undefined && !sent.ok && sent.exitCode !== 0) throw new CliExitError(sent.exitCode);
}

/**
 * `mu agent spawn --task <id> --send <text>`: spawn, claim the task for the
 * new agent and send the brief as ONE journaled attempt (spawnForTask). A
 * delivered attempt (now or by an earlier run) prints the same spawn record
 * as a plain `--send`; an UNKNOWN one exits 1 with the receipt, never a
 * resend. An unsent failure rolls back its own resources and rethrows.
 */
async function cmdSpawnTask(
  db: Db,
  name: string,
  workstream: string,
  task: string,
  text: string,
  opts: SpawnOpts,
  generated = false,
): Promise<void> {
  const out = await spawnForTask(db, {
    task,
    text,
    ...(generated ? { generated } : {}),
    ...(opts.attempt !== undefined ? { attempt: opts.attempt } : {}),
    spawn: spawnOptions(name, workstream, opts),
  });
  const rec = out.receipt;
  const agentName = out.agent?.name ?? rec.name;
  const fresh = out.agent !== undefined && "ctl" in out.agent ? out.agent : undefined;
  const sent: SpawnSend =
    out.state === "sent"
      ? {
          ok: true,
          sentBytes: Buffer.byteLength(text),
          transport: rec.transport ?? "ctl",
          ...(out.send?.state !== undefined ? { state: out.send.state } : {}),
          ...(rec.runs !== null ? { runs: rec.runs } : {}),
          msgId: rec.msgId,
          ...(rec.incarnation !== null ? { incarnation: rec.incarnation } : {}),
          delivery: "delivered",
          ...(out.send?.sessionFile !== undefined ? { sessionFile: out.send.sessionFile } : {}),
          ...(out.send?.readyScreen !== undefined ? { readyScreen: out.send.readyScreen } : {}),
          ...(out.send?.submitRetry ? { submitRetry: true as const } : {}),
          delivered: true,
        }
      : {
          ok: false,
          error: "AgentSendIndeterminateError",
          message: out.reason ?? "delivery unknown",
          exitCode: 1,
          msgId: rec.msgId,
          ...(rec.incarnation !== null ? { incarnation: rec.incarnation } : {}),
          delivery: "unknown",
        };
  // Arm what this attempt owes: the task and its agent, from the SAVED receipt (a replay
  // answers with the original run and incarnation). A stale identity (the agent was deleted
  // or the name now belongs to a replacement) arms nothing: never a replacement under an
  // old receipt. A delivery-UNKNOWN attempt arms its task only (the prompt may be running).
  const warnings: string[] = [];
  if (rec.warning !== null) pushWarning(warnings, rec.warning, opts.json);
  if (out.stale === undefined && rec.state !== "reserved" && rec.state !== "pane") {
    const armed =
      out.state === "sent" && out.agent !== undefined
        ? armSend(
            db,
            { name: agentName, workstreamName: workstream },
            {
              transport: rec.transport ?? "ctl",
              ...(rec.runs !== null ? { runs: rec.runs } : {}),
              ...(rec.incarnation !== null ? { incarnation: rec.incarnation } : {}),
            },
            [taskRef(workstream, task)],
          )
        : armSend(db, { name: agentName, workstreamName: workstream }, { transport: "ctl" }, [
            taskRef(workstream, task),
          ]);
    if (armed.warning !== undefined) pushWarning(warnings, armed.warning, opts.json);
  }
  if (out.state === "sent" && rec.runs !== null && out.stale === undefined) {
    setNextOutcome({
      kind: "sent",
      agent: { name: agentName, workstream },
      runs: rec.runs,
      ...(rec.incarnation !== null ? { incarnation: rec.incarnation } : {}),
    });
  } else if (
    out.state === "unknown" &&
    channelNamed(rec.transport, db)?.caps.receipt === "exact" &&
    out.stale === undefined
  ) {
    const row = getAgent(db, agentName, workstream);
    if (row !== undefined) {
      setNextOutcome({
        kind: "send-unknown",
        agent: { name: agentName, workstream },
        msgId: rec.msgId,
        agentId: row.incarnation,
      });
    }
  }
  const taskInfo = {
    id: task,
    attempt: rec.attemptKey,
    state: rec.state,
    replay: out.replay,
    brief: out.brief,
    claimed: rec.state !== "reserved" && rec.state !== "pane" && rec.state !== "failed",
    ...(out.stale !== undefined ? { stale: out.stale } : {}),
    ...(out.checked !== undefined ? { checked: out.checked } : {}),
  };
  if (opts.json) {
    const payload = {
      ...(out.agent !== undefined
        ? {
            agent: agentToOutput(out.agent, workstreamIdOf(db, workstream), {
              ...(fresh !== undefined
                ? {
                    ctl: fresh.ctl,
                    ctlSocket: fresh.ctlSocket,
                    ...(fresh.trustDialog === true ? { trustDialog: true } : {}),
                  }
                : {}),
            }),
          }
        : {}),
      ...(fresh !== undefined ? { ctl: fresh.ctl, ctlSocket: fresh.ctlSocket } : {}),
      send: sent,
      task: taskInfo,
      delivery: sent.delivery,
      msgId: rec.msgId,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    if (!sent.ok) {
      throw new CliExitError(1, {
        error: sent.error,
        message: sent.message,
        data: payload,
        extra: {
          msgId: rec.msgId,
          ...(rec.incarnation !== null ? { incarnation: rec.incarnation } : {}),
          delivery: "unknown",
        },
      });
    }
    emitJson(payload);
    return;
  }
  const verb = out.replay ? "Replayed" : "Spawned";
  console.log(
    `${verb} ${pc.bold(agentName)} for ${pc.bold(task)} (${rec.attemptKey}): ${
      out.state === "sent" ? "prompt delivered" : pc.yellow("delivery UNKNOWN; never resent")
    }`,
  );
  if (out.stale !== undefined) {
    console.log(
      pc.yellow(
        out.stale === "deleted"
          ? `  the agent of this attempt is gone; nothing runs for it`
          : `  the name now belongs to another agent; it was left alone`,
      ),
    );
  }
  if (out.state === "unknown") {
    console.error(pc.yellow(`warning: ${out.reason ?? "delivery unknown"}`));
  }
  if (out.brief === "pending")
    console.log(pc.dim("  brief not recorded yet; a replay records it once delivery is confirmed"));
  if (out.state === "unknown") throw new CliExitError(1);
}

/** `mu agent spawn --send`: the outcome of the send, as `--json` reports it. */
type SpawnSend =
  | {
      ok: true;
      sentBytes: number;
      transport: SendChannel;
      state?: string;
      runs?: number;
      /** The send's receipt id (`mu agent check`) and pi's incarnation (`wait --inc`). */
      msgId?: string;
      incarnation?: string;
      delivery?: "delivered";
      /** pi's session file, where the delegate's transcript is written. */
      sessionFile?: string;
      /** hooks: how the first paste's wait for the harness's ready screen ended. */
      readyScreen?: "ready" | "timeout" | "unread";
      /** hooks: the submit key was pressed once more for a paste left unsubmitted. */
      submitRetry?: true;
      delivered: boolean;
    }
  | {
      ok: false;
      error: string;
      message: string;
      exitCode: number;
      msgId?: string;
      incarnation?: string;
      delivery?: "unknown";
    };

/**
 * Send the first prompt to a just-spawned agent, so a caller that would
 * run spawn then send pays one mu process instead of two. The pane stays
 * up when the send fails: the spawn succeeded, and the caller decides.
 * A pi whose control socket never answered is not sent to (the send
 * could not be confirmed).
 */
async function spawnSend(db: Db, agent: SpawnedAgent, text: string): Promise<SpawnSend> {
  const fail = (err: unknown): SpawnSend => ({
    ok: false,
    error: err instanceof Error ? err.name : "Error",
    message: err instanceof Error ? err.message : String(err),
    exitCode: classifyError(err).exitCode,
    // A delivery-unknown send names its receipt: `mu agent check <agent> <msgId>`.
    ...(err instanceof AgentSendIndeterminateError && err.msgId !== undefined
      ? {
          msgId: err.msgId,
          delivery: "unknown" as const,
          ...(err.incarnation !== undefined ? { incarnation: err.incarnation } : {}),
        }
      : {}),
  });
  if (agent.ctl === "missing" || agent.ctl === "refused")
    return fail(
      new AgentCtlUnreachableError(
        agent.name,
        agent.workstreamName,
        agent.ctlSocket,
        agent.ctl,
        remoteLoopHost(agent),
      ),
    );
  let undelivered = false;
  try {
    const sent = await sendToAgent(db, agent.name, text, {
      workstream: agent.workstreamName,
      expect: { incarnation: agent.incarnation, paneId: agent.paneId },
      // Bound to the pi the spawn handshake saw: a replacement bound at the same socket path is refused.
      ...(agent.ctlIncarnation !== undefined ? { expectIncarnation: agent.ctlIncarnation } : {}),
      onUndelivered: () => {
        undelivered = true;
      },
    });
    return {
      ok: true,
      sentBytes: Buffer.byteLength(text),
      transport: sent.transport,
      ...(sent.state !== undefined ? { state: sent.state } : {}),
      ...(sent.runs !== undefined ? { runs: sent.runs } : {}),
      ...(sent.msgId !== undefined ? { msgId: sent.msgId, delivery: "delivered" as const } : {}),
      ...(sent.incarnation !== undefined ? { incarnation: sent.incarnation } : {}),
      ...(sent.sessionFile !== undefined ? { sessionFile: sent.sessionFile } : {}),
      ...(sent.readyScreen !== undefined ? { readyScreen: sent.readyScreen } : {}),
      ...(sent.submitRetry ? { submitRetry: true as const } : {}),
      delivered: !undelivered,
    };
  } catch (err) {
    return fail(err);
  }
}

export function wireSpawnCommand(agent: Command): void {
  const spawn = agent
    .command("spawn <name>")
    .description("Spawn a new agent in a mux pane")
    .option(
      "--cli <cli>",
      "agent CLI key (default: pi); also used as the lookup key for $MU_<UPPER_CLI>_COMMAND, e.g. --cli pi_big resolves $MU_PI_BIG_COMMAND. Omitted, a --host --command that is not pi is a command gate",
    )
    .option(
      "--command <cmd>",
      "executable to run in the pane (defaults to $MU_<CLI>_COMMAND or the cli value)",
    )
    .option("--tab <tab>", "mux window/tab name to group under (defaults to agent name)")
    .option("--role <role>", "full-access | read-only", "full-access")
    .option(
      "--cwd <dir>",
      "directory the pane starts in (default: yours); conflicts with --worktree",
    )
    .option(
      "--worktree",
      "run in its own git worktree (git worktree add --detach under the state dir); its path is the cwd",
    )
    .option("--from <ref>", "with --worktree: start at this commit or branch (default: HEAD)")
    .option(
      "--from-remote <ref>",
      "with --mule or --host --worktree: resolve this commit or branch inside the REMOTE repo (for repos with no local clone; conflicts with --from)",
    )
    .option(
      "--root <repo>",
      "with --worktree: the repo to add it to (default: the git root of your cwd). With --host: a REMOTE repo (default the profile's --repo), also without --worktree, as the start directory",
    )
    .option(
      "--host <profile>",
      "run on this host profile (mu host add): the pane runs its --shell template, which starts the remote pi and forwards its control socket here; --cwd and --worktree name REMOTE paths (the worktree is made by its --exec, under ~/.local/state/mu/remote-worktrees/<ws>/<name>); --root names the remote repo; the pane dying is the agent dying",
    )
    .option(
      "--mule <profile>",
      "run local pi on tmux or Rex with a remote worktree on a static mule plugin profile; implies --worktree and conflicts with --host and --cwd",
    )
    .option("--no-ctl", "skip the control-socket handshake with the mu pi extension")
    .option(
      "--model <id>",
      "the model, passed through the harness's own model flag (--model for claude, codex, grok, muse and pi)",
    )
    .option(
      "--next-free",
      "if <name> is taken, take the next free one (worker-1 → worker-2, review → review-2); --json's agent.name says which",
    )
    .option(
      "--send <text>",
      "send this text once the agent is up (one mu call for spawn + send; `-` reads stdin). A failed send keeps the pane and exits non-zero; --json still prints the spawn with send.error",
    )
    .option(
      "--task <id>",
      "bind the spawn to this task: claim it for the new agent after the pane exists, then send --send's text (default: the task's brief note, else its title) as its brief (pinned once delivered, kept when the task already has one). One journaled attempt: a failure before the send rolls back its own pane and claim; an unknown delivery keeps both and is never resent",
    )
    .option(
      "--attempt <key>",
      "with --task: name this attempt (default: the task id). The same key replays its saved outcome and never sends a second prompt; a delivered attempt whose agent is gone (closed, reaped) exits 4 and names the next key; reopened work needs a new key",
    )
    .option(...WORKSTREAM_OPT)
    .option(...JSON_OPT);
  addActionOptions(spawn).action(function (name: string) {
    const opts = (this as Command).opts() as {
      actionId?: string;
      initiator?: string;
      onBehalfOf?: string;
      actionOrigin?: string;
      nextFree?: boolean;
      host?: string;
      mule?: string;
      send?: string;
      task?: string;
      attempt?: string;
      model?: string;
      cli?: string;
      command?: string;
      tab?: string;
      role?: string;
      cwd?: string;
      workstream?: string;
      worktree?: boolean;
      from?: string;
      root?: string;
      ctl?: boolean;
      json?: boolean;
    };
    const sig = installWaitSignals();
    const run = handle((db) => cmdSpawn(db, name, opts, sig), this as Command);
    return run().finally(() => sig.dispose());
  });
}
