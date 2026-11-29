// mu — navigate: move a running pi agent's session leaf to an entry (pi's
// `/tree`, no branch summary) through its channel, and optionally send a
// prompt on that branch. Same session file, same pi process: this is how a
// caller revives a historical branch ("continue from here") or forks at or
// before an entry without restarting pi.
//
// pi decides where the leaf lands: a user message's entry lands on its parent
// (the branch BEFORE that prompt; the first prompt's parent is the root), any
// other entry on itself (the branch AT it). There is no null target.
//
// Only ctl can (pi's ctx.navigateTree through the mu pi extension); a channel
// without `navigate` refuses with AgentNavigateNeedsCtlError.

import { getAgent } from "../agents.js";
import { agentChannel, channelOf, channelTarget, type NavigateResult } from "../channels/index.js";
import type { Db } from "../db.js";
import { AgentNavigateNeedsCtlError, AgentNotFoundError } from "./errors.js";

export type NavigateAgentResult = NavigateResult & {
  agent: string;
  workstream: string;
  entryId: string;
};

export async function navigateAgent(
  db: Db,
  name: string,
  entryId: string,
  opts: { workstream: string; text?: string; socket?: string },
): Promise<NavigateAgentResult> {
  const agent = getAgent(db, name, opts.workstream);
  if (!agent) throw new AgentNotFoundError(name, opts.workstream);
  const target = channelTarget(db, agent, opts.socket);
  const channel = agentChannel(target);
  if (!channel.navigate) {
    throw new AgentNavigateNeedsCtlError(name, opts.workstream, channelOf(agent));
  }
  const r = await channel.navigate(target, entryId, {
    ...(opts.text !== undefined ? { text: opts.text } : {}),
  });
  return { agent: name, workstream: opts.workstream, entryId, ...r };
}
