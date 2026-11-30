// Two tagged --next-free spawns racing onto one plugin host slot (slice 4 §1): the arm that
// loses is refused before any job of its own exists, so its receipt is `failed` (a retry may
// run), never `unknown` because the WINNER's row and job hold the name it first picked.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionContext } from "../src/action-context.js";
import { readActionReceiptRow } from "../src/action-receipts.js";
import { spawnTagged } from "../src/agents/action-spawn.js";
import { pluginHostFixture } from "./_plugin-host.js";

const ctx = (n: number): ActionContext => ({
  actionId: `8c2d1f00-aaaa-4bbb-8ccc-0000000000b${n}`,
  initiator: "mural:install-1",
  onBehalfOf: null,
  origin: null,
});

const h = pluginHostFixture({ handshakeInProcess: true });
const arm = (n: number) =>
  spawnTagged(h.db, {
    spawn: {
      name: "w",
      workstream: "ws",
      host: "box",
      cli: "claude",
      nextFree: true,
      actionContext: ctx(n),
    },
  });

let log: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  await h.setup({}, { hostFacts: { maxJobs: 1 } });
  log = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => log.mockRestore());

describe("racing tagged --next-free spawns on a plugin host", () => {
  it("the loser's clean refusal is failed, never unknown", async () => {
    const out = await Promise.allSettled([arm(1), arm(2)]);
    const states = [1, 2].map((n) => readActionReceiptRow(h.db, ctx(n).actionId)?.state);
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(states.sort()).toEqual(["done", "failed"]);
  });
});
