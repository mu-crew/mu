// mu — the channel layer's composition (plugins spec D9, the P1 ruling): a
// channel implementation (`ChannelImpl`) served as an `AgentChannel`. A channel
// reports turn state and its link; this module is where its readings get
// `alive`, from the job (`withJobLiveness`), and where its watch's verdicts
// become the wait's observations (`jobObservation`). `readAgentStates`
// (./dispatch.ts) reads through `composedStates` too, so no reading reaches
// mu with a liveness a channel chose (test/channel-registry.test.ts,
// test/channel-names.test.ts).

import { agentKey, readBaseStates, type StateAgentRef, type StateReading } from "../agent-state.js";
import type { AgentObservation, ObservedAgent, ObservedWatch } from "../agents/observe.js";
import {
  jobObservation,
  readingWithLiveness,
  stateRefJob,
  targetObservation,
  withJobLiveness,
} from "../jobs/kinds.js";
import type {
  AgentChannel,
  ChannelImpl,
  ChannelObservation,
  ChannelReading,
  ChannelReadOptions,
  ChannelWatch,
} from "./types.js";

/** A reading without the channel's own marks, as it reaches mu. */
const stripMarks = ({ unanswered: _u, ...turn }: ChannelReading): ChannelReading => turn;

type TurnRead = Exclude<ChannelImpl["readTurns"], "base">;

/**
 * The state of each agent, read by its channel: agents grouped by their
 * channel's own read (one call per read function), then the shared base read
 * for every agent on a `base` channel. With `views`, an agent whose channel
 * did not answer (`ctl` missing or refused) joins the base read for its
 * view's liveness only (`livenessOnly`), and the view's verdict stands;
 * without, its reading stays alive (no answer is no death), as a channel's
 * own read always reported it.
 */
export async function composedStates(
  agents: readonly StateAgentRef[],
  channelOf: (a: StateAgentRef) => Pick<ChannelImpl, "readTurns" | "liveness">,
  opts: ChannelReadOptions,
  views: boolean,
): Promise<Map<string, StateReading>> {
  const groups = new Map<TurnRead, StateAgentRef[]>();
  const byKey = new Map<string, StateAgentRef>();
  const liveness = new Map<string, Liveness>();
  for (const a of agents) {
    byKey.set(agentKey(a), a);
    const c = channelOf(a);
    if (c.liveness !== undefined) liveness.set(agentKey(a), c.liveness);
    const read = c.readTurns;
    if (read === "base") continue;
    groups.set(read, [...(groups.get(read) ?? []), a]);
  }
  const readings = new Map<string, StateReading>();
  const unanswered = new Map<string, ChannelReading>();
  for (const [read, group] of groups) {
    for (const [key, turn] of await read(group, opts)) {
      const agent = byKey.get(key);
      if (agent === undefined) continue;
      const live = liveness.get(key);
      if (live !== undefined) readings.set(key, readingWithLiveness(turn, await live(agent)));
      else if (
        views &&
        (turn.ctl === "missing" || turn.ctl === "refused" || turn.unanswered === true)
      )
        unanswered.set(key, turn);
      else readings.set(key, await withJobLiveness(stripMarks(turn), stateRefJob(agent)));
    }
  }
  // A plugin channel's agent it gave no reading for: unknown turn, its liveness still the job's
  // (never the shared view read's verdict).
  for (const [key, live] of liveness) {
    const agent = byKey.get(key);
    if (readings.has(key) || agent === undefined) continue;
    const turn: ChannelReading = {
      state: "unknown",
      source: "none",
      since: null,
      reason: "the channel gave no reading",
    };
    readings.set(key, readingWithLiveness(turn, await live(agent)));
  }
  const rest = agents.filter((a) => !readings.has(agentKey(a)));
  if (rest.length === 0) return readings;
  // An unanswered agent keeps only the view's liveness, so it never needs the
  // murmur remote read (whose rows are always alive).
  const base = await readBaseStates(
    rest,
    opts,
    views ? new Set(unanswered.keys()) : opts.livenessOnly,
  );
  for (const [key, view] of base) {
    const turn = unanswered.get(key);
    const agent = byKey.get(key);
    if (turn === undefined || agent === undefined) readings.set(key, view);
    else readings.set(key, await withJobLiveness(stripMarks(turn), stateRefJob(agent), view));
  }
  return readings;
}

type Liveness = NonNullable<ChannelImpl["liveness"]>;

/**
 * An observation of a plugin channel's agent, as the REQUESTED target's: its identity is the
 * target's (a foreign one is an unknown turn), and its liveness the target's job status.
 */
async function liveObservation(
  o: ChannelObservation,
  live: Liveness,
  target: ObservedAgent,
): Promise<AgentObservation> {
  return targetObservation(o, target, await live(target));
}

let livenessPollMs = 5_000;
/** TEST SEAM: how often a plugin channel's open watch asks the job's liveness. */
export function setLivenessPollForTests(ms: number | undefined): void {
  livenessPollMs = ms ?? 5_000;
}

/**
 * A plugin channel's watch: its observations are the target's, dead when its job is gone, asked
 * at the start, at the end, and while it is open (a job that dies mid-turn ends the watch dead).
 */
async function liveWatch(
  w: ChannelWatch,
  live: Liveness,
  target: ObservedAgent,
  signal: AbortSignal,
): Promise<ObservedWatch> {
  const initial = await liveObservation(w.initial, live, target);
  // A job gone before the watch began: its initial state is dead, and so is its end.
  if (initial.status === null) return { initial, settled: Promise.resolve(initial) };
  const died = new Promise<AgentObservation>((resolve) => {
    // One stop for settle, death and abort: a poll still in flight when it runs never rearms.
    let stopped = false;
    const stop = (): void => {
      stopped = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    };
    const tick = async (): Promise<void> => {
      if (stopped) return;
      const o = await liveObservation(w.initial, live, target);
      if (stopped) return;
      if (o.status === null) {
        stop();
        resolve(o);
      } else timer = setTimeout(tick, livenessPollMs);
    };
    let timer = setTimeout(tick, livenessPollMs);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    void w.settled.finally(stop).catch(() => {});
  });
  return {
    initial,
    ...(w.afterRuns !== undefined ? { afterRuns: w.afterRuns } : {}),
    settled: Promise.race([w.settled.then((o) => liveObservation(o, live, target)), died]),
  };
}

/** A channel watch as the wait reads it. */
function observedWatch(w: ChannelWatch): ObservedWatch {
  return {
    initial: jobObservation(w.initial),
    ...(w.afterRuns !== undefined ? { afterRuns: w.afterRuns } : {}),
    settled: w.settled.then(jobObservation),
  };
}

/** `watch` as the wait reads it; for the SDK's raw ctl watch too. */
export async function composedWatch(
  w: Promise<ChannelWatch | undefined>,
): Promise<ObservedWatch | undefined> {
  const watch = await w;
  return watch === undefined ? undefined : observedWatch(watch);
}

/** The channel implementation served as mu reaches it. Frozen: no caller replaces a read. */
export function composeChannel(impl: ChannelImpl): AgentChannel {
  const live = impl.liveness;
  return Object.freeze({
    ...impl,
    readStates: (agents, opts) => composedStates(agents, () => impl, opts, false),
    watch: async (target, signal, opts) => {
      if (live === undefined) return composedWatch(impl.watch(target, signal, opts));
      const w = await impl.watch(target, signal, opts);
      return w === undefined ? undefined : liveWatch(w, live, target.agent, signal);
    },
    lastRun: async (target, opts) => {
      const r = await impl.lastRun(target, opts);
      if (r === undefined) return undefined;
      return live === undefined ? jobObservation(r) : liveObservation(r, live, target.agent);
    },
  } satisfies AgentChannel);
}
