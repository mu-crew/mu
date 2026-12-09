// mu — advisory spawn refusal for a second managed backend (spec A §8.2).
//
// A workstream lives on one backend (tmux or Rex). A spawn refuses
// while a registered pane names another one, a retired herdr row included,
// without probing it for liveness.
// Exception: the global `scratch` workstream is shared by `mu_delegate` across
// sessions; a stale row on another supported backend (tmux/rex) whose pane is
// proven gone is reaped instead of blocking every delegate on the active backend.
// Advisory: two first spawns can race.
// A Rex terminal driving tmux workers is fine: only rows count, not the terminal.

import { deleteAgent, listAgents } from "../agents.js";
import type { Db } from "../db.js";
import { jobOutlivesView } from "../jobs/kinds.js";
import { foreignBackend, foreignPaneProvenGone } from "../mux/binding.js";
import { activeMux } from "../mux/detect.js";
import { isScratchWorkstream } from "../workstream.js";
import { MuxBackendMismatchError } from "./errors.js";

export async function assertBackendBinding(db: Db, workstream: string): Promise<void> {
  const active = (await activeMux()).name;
  const scratch = isScratchWorkstream(workstream);
  for (const row of listAgents(db, { workstream })) {
    const other = foreignBackend(row.paneId, active);
    if (other === undefined) continue;
    if (
      scratch &&
      other !== "herdr" &&
      !(await jobOutlivesView(db, row.incarnation)) &&
      (await foreignPaneProvenGone(other, row.paneId, row.paneIdentity))
    ) {
      deleteAgent(db, row.name, workstream, { incarnation: row.incarnation });
      continue;
    }
    throw new MuxBackendMismatchError(workstream, active, other, row.name);
  }
}
