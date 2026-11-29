// mu — `mu agent navigate <name> --entry <id> [--send <text|->]`: move a
// running pi agent's session leaf to an entry (pi's /tree, no summary) over
// its control socket, then optionally send a prompt on that branch. Kept out
// of src/cli/agents.ts, which is past its cap.

import type { Command } from "commander";
import { AgentNavigateNeedsCtlError } from "../agents/errors.js";
import { navigateAgent } from "../agents/navigate.js";
import {
  assertAgentInWorkstream,
  emitJson,
  handle,
  JSON_OPT,
  resolveEntityRef,
  UsageError,
  WORKSTREAM_OPT,
} from "../cli.js";
import type { Db } from "../db.js";
import { pc } from "../output.js";
import { readStdinText, STDIN_ARG } from "./stdin.js";

export async function cmdNavigate(
  db: Db,
  rawName: string,
  opts: { workstream?: string; entry?: string; send?: string; json?: boolean },
): Promise<void> {
  if (opts.entry === undefined || opts.entry === "") {
    throw new UsageError("--entry <id> must name a session entry");
  }
  const text = opts.send === STDIN_ARG ? await readStdinText("send text") : opts.send;
  if (text === "") throw new UsageError("--send needs non-empty text");
  const { name, workstream: ws } = await resolveEntityRef(db, rawName, opts, "agent");
  assertAgentInWorkstream(db, name, opts.workstream);
  let r: Awaited<ReturnType<typeof navigateAgent>>;
  try {
    r = await navigateAgent(db, name, opts.entry, {
      workstream: ws,
      ...(text !== undefined ? { text } : {}),
    });
  } catch (e) {
    // Wrong recipe, before any effect: the usage lane (exit 2).
    if (e instanceof AgentNavigateNeedsCtlError) throw new UsageError(e.message);
    throw e;
  }
  if (opts.json) {
    emitJson(r);
    return;
  }
  const sent = text === undefined ? "" : pc.dim(` and sent ${Buffer.byteLength(text)} bytes`);
  console.log(`${pc.bold(name)} → entry ${r.entryId}${sent}`);
}

export function wireNavigateCommand(agent: Command): void {
  agent
    .command("navigate <name>")
    .description(
      "Move a pi agent's session to an entry (pi's /tree, no summary, same file) over ctl. A user message's entry lands before that prompt (the first one's: the root), any other entry at it. Refused while busy; exit 2 off the ctl channel.",
    )
    .requiredOption("--entry <id>", "the session entry id to move to")
    .option("--send <text>", "then send this prompt on that branch ('-' reads stdin)")
    .option(...WORKSTREAM_OPT)
    .option(...JSON_OPT)
    .action(function (name: string) {
      const opts = (this as Command).opts() as {
        workstream?: string;
        entry?: string;
        send?: string;
        json?: boolean;
      };
      return handle((db) => cmdNavigate(db, name, opts), this as Command)();
    });
}
