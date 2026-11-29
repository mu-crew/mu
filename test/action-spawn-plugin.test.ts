// A tagged taskless spawn on an at-start plugin kind (slice 4 §1, plugins spec D8 G1a): the
// first prompt rides job.start, so a recovery of an `unknown` action asks the carrier's
// job.lookup for the start's evidence before it gives up. Never a second start.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionContext } from "../src/action-context.js";
import { readActionReceiptRow } from "../src/action-receipts.js";
import { spawnTagged } from "../src/agents/action-spawn.js";
import { pluginHostFixture } from "./_plugin-host.js";

const id = "8c2d1f00-aaaa-4bbb-8ccc-0000000000a1";
const ctx: ActionContext = {
  actionId: id,
  initiator: "mural:install-1",
  onBehalfOf: null,
  origin: null,
};

const h = pluginHostFixture({ handshakeInProcess: true });
const spawn = () =>
  spawnTagged(h.db, {
    spawn: { name: "w1", workstream: "ws", host: "box", cli: "claude", actionContext: ctx },
    text: "go",
  });

let log: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  await h.setup({ firstTurn: "at-start" });
  log = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => log.mockRestore());

describe("tagged at-start spawn recovery", () => {
  it("an unknown start that did happen: the recovery's job.lookup finishes it; one start", async () => {
    h.f.set({ faults: { "job.start": ["effectThenExit"] } });
    expect((await spawn()).actionReceipt.state).toBe("unknown");
    expect(readActionReceiptRow(h.db, id)?.msgId).not.toBeNull();
    const again = await spawn();
    expect(again).toMatchObject({
      replayed: true,
      actionReceipt: { state: "done", result: { delivery: "sent" } },
    });
    expect(h.calls("job.lookup").length).toBeGreaterThan(0);
    expect(h.calls("job.start")).toHaveLength(1);
    expect(h.f.backend().starts).toBe(1);
  });
});
