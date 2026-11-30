// A provider host from the fake plugin whose job kind's agents use its channel
// (`cloud`), and a multiplexer stub that records the views it opens (their
// commands never run). `pluginHostFixture()` installs its own beforeEach and
// afterEach: a temp DB, the stub, and the plugin sessions closed after.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { type SpawnAgentOptions, type SpawnedAgent, spawnAgent } from "../src/agents/spawn.js";
import { setLivenessPollForTests } from "../src/channels/compose.js";
import { type Db, openDb } from "../src/db.js";
import { acquireHost } from "../src/host-lifecycle.js";
import { type MuxBackend, setMuxForTests, tmuxBackend } from "../src/mux.js";
import { addPlugin, closePluginSessions } from "../src/plugins/registry.js";
import { ensureWorkstream } from "../src/workstream.js";
import { rmFixtureDir } from "./_fs.js";
import { type FakePlugin, fakePlugin, providerSeams } from "./_plugin.js";
import { registerFixturePlugin } from "./_plugin-handshake.js";

export const CLOUD = {
  name: "cloud",
  caps: {
    fence: "none",
    receipt: "exact",
    dedupe: { send: { exact: true, windowMs: 60_000 } },
    steer: "none",
    interrupt: "exact",
    fresh: "none",
    answer: false,
    command: false,
    watch: "stream",
    settleText: "tied",
  },
};

import { FAKE_SERVER_IDENTITY } from "./_verbs-mock.js";

export interface PluginHost {
  db: Db;
  dir: string;
  f: FakePlugin;
  /** The views the stub opened, by pane id (deleted when killed). */
  panes: Map<string, { command: string; paneOptions?: Record<string, string> }>;
  /** The fake backend's stops counted at each kill: a detached close stops first. */
  stopsAtKill: number[];
  stubMux(over?: Partial<MuxBackend>): void;
  /** Register the fake (its job seam patched by `job`) and acquire `box` from it. */
  setup(
    job?: Record<string, unknown>,
    config?: Record<string, unknown>,
    link?: Record<string, unknown>,
  ): Promise<void>;
  spawn(o?: Partial<Omit<SpawnAgentOptions, "actionContext">>): Promise<SpawnedAgent>;
  calls(method: string): Array<{ method: string; params: Record<string, unknown> }>;
  /** From now on, every job.status answers ended. */
  ended(): void;
}

export function pluginHostFixture(opts: { handshakeInProcess?: boolean } = {}): PluginHost {
  const h = {} as PluginHost;
  h.stubMux = (over = {}) => {
    let n = 0;
    setMuxForTests({
      ...tmuxBackend,
      serverIdentity: async () => FAKE_SERVER_IDENTITY,
      anchorsPanes: false,
      ensureSession: async () => ({ created: false }) as never,
      spawnAgent: async (o) => {
        const id = `%${++n}`;
        h.panes.set(id, {
          command: o.command,
          ...(o.paneOptions ? { paneOptions: o.paneOptions } : {}),
        });
        o.onPaneCreated?.(id, FAKE_SERVER_IDENTITY);
        return id;
      },
      paneAlive: async (p) => h.panes.has(typeof p === "string" ? p : p.paneId),
      paneResult: async (p) =>
        h.panes.has(typeof p === "string" ? p : p.paneId)
          ? { state: "running" }
          : { state: "absent" },
      killPane: async (id) => {
        h.stopsAtKill.push(h.f.backend().stops);
        h.panes.delete(id.paneId);
      },
      listPanes: async () => [...h.panes.keys()].map((paneId) => ({ paneId, command: "sh" })),
      capture: async () => "",
      // The stub server answering now (`serverIdentity`, overridable) is the only one whose
      // panes the fenced probe sees; another identity is foreign, as tmux's guard reports it.
      paneOnServer: async (p, identity) =>
        (await (over.serverIdentity ?? (async () => FAKE_SERVER_IDENTITY))()) !== identity
          ? "foreign"
          : h.panes.has(p)
            ? "present"
            : "absent",
      ...over,
    });
  };
  h.setup = async (job = {}, config = {}, link = {}) => {
    const seams = { ...providerSeams({ channel: "cloud", ...job }, link), channel: CLOUD };
    h.f = fakePlugin(h.dir, { seams, turnMs: 30, ...config });
    if (opts.handshakeInProcess) await registerFixturePlugin(h.db, h.f);
    else await addPlugin(h.db, "fake", h.f.argv);
    await acquireHost(h.db, { name: "box", provider: "fake", params: {}, repo: "/work" });
  };
  h.spawn = (o = {}) =>
    spawnAgent(h.db, { name: "w1", workstream: "ws", host: "box", cli: "claude", ...o });
  h.calls = (m) => h.f.calls().filter((c) => c.method === m);
  h.ended = () => h.f.set({ replies: { "job.status": { state: "ended", exit: 0 } } });
  beforeEach(() => {
    h.dir = mkdtempSync(join(tmpdir(), "mpch-"));
    h.db = openDb({ path: join(h.dir, "mu.db") });
    ensureWorkstream(h.db, "ws");
    h.panes = new Map();
    h.stopsAtKill = [];
    h.stubMux();
  });
  afterEach(async () => {
    setLivenessPollForTests(undefined);
    setMuxForTests(undefined);
    await closePluginSessions();
    h.db.close();
    rmFixtureDir(h.dir);
  });
  return h;
}
