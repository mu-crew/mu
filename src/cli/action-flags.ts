// mu — the action flags (`--action-id`, `--initiator`, `--on-behalf-of`,
// `--action-origin`) shared by `delegates register`, `agent spawn` and `task
// note`, and the failure document of a tagged call (slice 4 §1). The journal
// itself is src/action-receipts.ts.

import type { Command } from "commander";
import type { ActionContext } from "../action-context.js";
import {
  ActionBusyError,
  ActionConflictError,
  ActionContextInvalidError,
  type ActionFlags,
  ActionPendingError,
  actionContextFromFlags,
  readActionReceipt,
} from "../action-receipts.js";
import type { Db } from "../db.js";
import { isJsonMode } from "../output.js";
import { CliExitError, classifyError, UsageError } from "./handle.js";

/** Add the four action flags to a verb. */
export function addActionOptions(cmd: Command): Command {
  return cmd
    .option(
      "--action-id <uuid>",
      "tag this call with a declared action (needs --initiator): journaled on this DB; the same id replays its saved result, another request under it exits 4",
    )
    .option(
      "--initiator <principal>",
      "who declared the action: mural:<id>, user:<id> or agent:<ws>/<name>",
    )
    .option("--on-behalf-of <user>", "with --action-id: the user it was done for (user:<id>)")
    .option(
      "--action-origin <ref>",
      "with --action-id: where it came from: thread:pi:<uuid>@<entryId> or task:<ws>/<id>",
    );
}

/** The verb's action context from its flags; undefined without any. Bad flags: usage (exit 2). */
export function actionContextOf(opts: ActionFlags): ActionContext | undefined {
  try {
    return actionContextFromFlags(opts);
  } catch (err) {
    if (err instanceof ActionContextInvalidError)
      throw new UsageError(err.message, { showHelp: false });
    throw err;
  }
}

/**
 * Run a tagged verb: a busy, conflicting or pending action exits 4, and any
 * failure after a receipt exists carries it, as ONE failure document under
 * --json (`actionReceipt`, `replayed: false`). Untagged: `fn` as is.
 */
export async function runTagged<T>(
  db: Db,
  ctx: ActionContext | undefined,
  fn: () => Promise<T> | T,
): Promise<T> {
  if (ctx === undefined) return await fn();
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CliExitError || err instanceof UsageError) throw err;
    const action =
      err instanceof ActionConflictError ||
      err instanceof ActionBusyError ||
      err instanceof ActionPendingError;
    const receipt =
      (action ? (err as { receipt?: unknown }).receipt : undefined) ??
      readActionReceipt(db, ctx.actionId);
    if (!action && receipt === undefined) throw err;
    const exit = action ? 4 : classifyError(err).exitCode;
    const message = err instanceof Error ? err.message : String(err);
    if (!isJsonMode()) {
      console.error(`error: ${message}`);
      throw new CliExitError(exit);
    }
    throw new CliExitError(exit, {
      error: err instanceof Error ? err.name : "Error",
      message,
      extra: { actionReceipt: receipt ?? null, replayed: false },
    });
  }
}
