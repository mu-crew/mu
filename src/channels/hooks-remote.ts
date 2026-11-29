// mu — the `hooks` channel's remote path: a hook harness worker on a host
// (spec D11).
//
// The remote read is murmur 2.x's remote area (`murmur pane --remote`) with its
// events relayed into the local pane's inbox (`murmur hook mu`). murmur 3 removed
// both, and mu no longer calls either. The replacement (the harness's OSC 7501
// record crossing the ssh stream, the Stop recorder on the host) is the remote
// design (ut-hooks-osc u6), not built yet. Until it is, every read of a remote
// worker fails with a reason, so a send gate, an interrupt, an answer, a watch
// and a collect on one refuse and say why: never a silent read of a local pane
// that cannot tell the worker's turns.

import type { Db } from "../db.js";
import type { RemoteReader, RemoteReadResult } from "./types.js";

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

/** Why every remote read fails until the remote design lands. */
export const REMOTE_HOOKS_UNSUPPORTED =
  "a remote hooks worker has no state read on this build: it was read through murmur 2.x's remote area, which murmur 3 removed, and the OSC 7501 + Stop recorder read of a remote node is not built yet";

/** The refusal of a remote hooks task spawn or send: the reason plus whom it is about. */
export function remoteHooksRefusal(agent: string, host: string): string {
  return `${REMOTE_HOOKS_UNSUPPORTED} (worker ${agent} on ${host}); nothing was spawned or sent`;
}

/** One read of `agent`'s node: always the reason it cannot be read. Never throws. */
export async function readRemoteHooks(
  _db: Db,
  agent: RemoteHooksAgent,
  _write?: Record<string, unknown>,
  _budgetMs?: number,
): Promise<RemoteReadResult> {
  return {
    ok: false,
    reason: `${REMOTE_HOOKS_UNSUPPORTED} (worker ${agent.name} on ${agent.host})`,
  };
}

/** The reader `channelTarget` attaches to a remote `hooks` row. */
export function remoteReader(db: Db, agent: RemoteHooksAgent): RemoteReader {
  return {
    host: agent.host,
    key: agent.key,
    read: (opts = {}) => readRemoteHooks(db, agent, opts.write, opts.budgetMs),
  };
}
