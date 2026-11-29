# VISION: A persistent crew of agents

Terms are defined in [VOCABULARY.md](VOCABULARY.md).

## What mu is

mu is a small, durable control plane for a persistent crew of AI agents
in multiplexer panes. Agents have names and roles, outlive sessions, and
work on a built-in task graph, each in its own git worktree. Humans and
agents drive them through one CLI. State lives in one SQLite file. Every
feature is a typed verb over that state or a reconciled view of reality.

```bash
mu agent spawn worker-1   --tab Backend --worktree
mu agent spawn reviewer-1 --tab Review  --worktree --role read-only
mu task add --title "Build auth" --impact 80 --effort-days 3
mu task claim build_auth --for worker-1 --evidence "have implementation plan"
mu agent send worker-1 "Implement build_auth per the description"
mu state -w <ws>                        # canonical state, one JSON document
mu log --tail                           # subscribe to every state change
```

Everything else makes those lines recover from failure and scale to
dozens of agents and hundreds of tasks.

## Why it exists

Existing tools force a choice:

- **Hidden subagents** (pi-subagents, the Claude Code and Codex task
  tools) hand one-shot work to a child you cannot see, steer, or keep
  talking to. Its transcript collapses into a result.
- **tmux orchestration tools** spawn agents in panes but leave
  coordination to chat transcripts or filesystem conventions.
- **Task trackers** (GitHub Issues, Linear) model the work but do not
  run the agents.
- **Large orchestration platforms** hold the coordination state but
  carry breadth that costs more to maintain than it returns. See
  [What a prior runtime taught us](#what-a-prior-runtime-taught-us).

mu joins the first three without becoming the fourth.

## Design principles

### 1. The CLI is the product

Everything mu does works from a shell without the caller loading mu's
own pi extension. A feature that requires the caller to load it does not
ship. A harness capability supplied by another tool, such as
mule's pi extension for a remote workspace, belongs in
[STANCE's limits table](https://github.com/mu-crew/.github/blob/main/STANCE.md),
not in mu.

mu's pi extension serves the control socket and the `mu_delegate` tool,
and three rules keep it thin:

1. **The DB is canonical.** The extension reads and writes through the
   same modules as the CLI. It keeps no state of its own.
2. **Every operation works from the CLI.** No extension tool has logic
   the CLI lacks.
3. **The skill teaches the CLI.** A pi session without the extension
   still gets a working mu from [skills/mu/SKILL.md](../skills/mu/SKILL.md).

Delegation is CLI: a `kind=delegate` task (`mu delegates register`), a
spawn bound to it, and `mu wait`. `mu_delegate` only adds admission
control and the settle wait that hands the answer to the parent; the
answer itself is the delegate task's report.

### 2. One DB is canonical

All state lives in `~/.local/state/mu5/mu.db` (SQLite WAL, safe for
concurrent processes). Older majors' state dirs are different DBs.
In-memory state is a cache. The extension and the CLI share the DB, so
they cannot diverge.

### 2b. One log records every change

The `ops` table is the only change record. SQLite triggers write it in
the same transaction as the mutation, so capture cannot be forgotten or
drift from the data. Sync, rebuild, and history are queries or
replays over that log.

Reads still go to the tables. mu is not event-sourced: the tables are
the materialized view and triggers keep them in step with the ops.
`mu doctor` rebuilds into a temp DB and diffs, so that is verified, not
assumed. A capture bug therefore breaks sync and rebuild at once,
which is why the drift check is load-bearing.

### 2c. Local-first, transport-agnostic

Every machine keeps a complete DB. Machines exchange append-only JSONL
segments, one per machine with a single writer, so no file is contended
and any file mover works (Syncthing, rsync, scp, git, a USB stick). mu
reads and writes files. The user owns transport. mu has no network
code, no daemon, and no membership config: peers are found from the
segment files present.

Of an agent's [four places](guide/placement.md), the loop, workspace
and shell may be on a host, but the DB stays local and every host hop goes
through the user's link (a stored template or a registered plugin), never
mu's own SSH.

### 3. Reality wins reconciliation

`mu agent list` queries the mux, prunes ghosts, and surfaces orphans.
The DB records what mu last observed.

### 4. Agents are dumb workers; the task graph is the brain

The task DAG is the center of mu, not a sidecar. Tasks require `impact`
and `effort_days`. Edges are `blocks` relations. `ready`, `blocked`, and
`goals` are SQL views. The parallel-track detector runs union-find and
merges diamonds, so two agents never collide on a shared dependency.

"What next?" and "can we parallelize?" are deterministic queries. The
LLM decides what to type to an agent. The graph decides which agent gets
which task.

### 5. One workstream per mux session

A workstream is a mux session: a tmux session on tmux, a Rex session on
Rex. Its agents are panes in that session, so
`tmux a -t mu-<workstream>` shows the whole crew. Workstreams on one
machine are separate sessions, partitioned in the DB by `workstream_id`.
The crew survives detach and reattach.

The multiplexer is a backend chosen by detection
(`MU_MUX` → `$TMUX` → a Rex terminal → `PATH`).
Topology, the pane send (Rex's paste, the
tmux paste only the `hooks` channel uses), scrollback capture, pane-id
validation, and identity fallback live behind `MuxBackend` in `src/mux/`.
There are two implementations: tmux and Rex. A third needs its own
friction evidence (herdr was one, retired in mu 6).

### 6. Five first-class harnesses, with reported agent state

mu never infers agent state from pane text. Each state source reports it:

| Agent | Send, abort, wait | State |
| --- | --- | --- |
| pi on `ctl` (any backend, local or remote over `ssh -L` or a carrier's forward) | control socket, exact | control socket |
| claude, codex, cursor-agent, muse on tmux (`hooks`), local; pi on its `MU_PI_CHANNEL=hooks` fallback | clear the input line, paste, then Enter; confirmed by the record's busy flip or a settled-turn rise, never resent | the pane's OSC 7501 record and mu's Stop recorder (`hook_turns`) |
| claude, codex, cursor-agent, muse on tmux (`hooks`), `--host` | clear the input line, paste, then Enter; `ack: sent`, confirmed by the next wait or send gate's read of the node | none yet: a remote hooks worker's state read fails with a reason (u6) |
| other CLI on Rex | mux (paste, then Enter) | the agent's own OSC 7501 report |
| other CLI on vtmux | none: send refused | the pane's native OSC 7501 report |
| other CLI on vanilla tmux | none: send refused | murmur |

With no source, state is `unknown` with a reason. A pi agent whose
socket does not answer fails loudly; mu never falls back to pasting for
pi (the `hooks` fallback is chosen at spawn and recorded, never on a
failure). The tmux paste is the `hooks` channel's alone, because there the
harness's hook event confirms what a paste cannot confirm itself: a send
is gated on the reported state (never into a permission dialog, which
`mu agent answer` takes), and a local one that no event confirms reports
`unknown` and is never resent. murmur is optional for a pi on `ctl`; a pi
on the `hooks` fallback needs it.

pi, claude, codex, cursor-agent and muse are first-class: each can
orchestrate and each can work, mixed in one crew, and one contract suite runs
every verb against every channel. pi keeps the exact channel; the other four
come as close as their hooks allow, and the guide names what they still
lack. `MU_<KEY>_COMMAND` swaps the command for every spawn of that key
(`MU_PI_COMMAND="pi-alt --some-flag"`); spawn accepts any command and
`agents.cli` is TEXT.

### 7. TypeScript on Node

mu uses a few well-known npm dependencies (`commander`,
`better-sqlite3`, `cli-table3`, `picocolors`, and `ink` for the
dashboard). There is no native code to maintain and no build matrix.

- **Types pay.** The typed error classes map to exit codes in
  `handle()`. The `assertXInWorkstream` family stays type-safe across
  namespaces. `noUncheckedIndexedAccess` has caught real bugs.
- **`better-sqlite3` fits.** Synchronous calls match a short-lived CLI,
  and `db.transaction()` is the right shape.
- **Iteration is fast.** Several substantive changes a day land in a
  codebase one agent can still hold in pieces.

The weak spot is cold start: Node takes 30–50 ms to boot, which matters
only in tight loops. If that changes, Rust is the port target.
`better-sqlite3` needs prebuilds (darwin-arm64/x64, linux-x64/arm64,
win32-x64) or a C++ toolchain.

### 8. Schema-first: typed verbs over read views, SQL as escape hatch

- **Read views**: the `ready`, `blocked`, and `goals` views, and
  `mu state` as the state read.
- **Typed verbs** that map to resource transitions (`task claim`,
  `task close`, `agent spawn --worktree`, `workstream teardown`).
- **`--json` on every read verb**, so scripts use `jq`, not table parsing.
- **`mu sql`** underneath, as the explicit escape hatch.

There is no DSL, no workflow engine, and no verb registry. The commander
wiring in `src/cli.ts` is the verb surface. A new verb is one SDK function
plus one commander block.

The [plugins spec](specs/2026-11-09-mu-plugins.md) allows one plugin
system, for remote and elastic agent backends. A **plugin** is an
executable that the user registers by path and mu never discovers. mu runs
it as a child and talks to it over a versioned stdio protocol. A plugin
implements one of four seams: host provider, link, job kind or agent
channel. Each seam is one TypeScript interface, and mu's built-ins
implement the same interface in process. A plugin adds no verbs, tasks or
mux backends. It owns no state machine and never writes the DB: it
reports facts, and mu records the transitions.

### 9. Observed vs claimed

A mutating verb records what the caller said it relied on.
`mu task close design --evidence "npm test exit 0"` lands in the ops log
with the evidence. mu does not run the tests, but `mu log` can search
the grounding for every change.

### 10. Get out of the model's way

mu coordinates agents and does not reason about them. It does not own:

- **Model selection or thinking levels.** No tiers, no provider matrix.
  `spawn --model` hands the name, unread, to the harness's own model
  flag; anything else (pi's `--thinking`) goes in the spawn command.
- **Prompts.** No system-prompt templates and no role registry. The
  prompt is the spawn command plus the first message.
- **Tool routing.** The agent CLI owns tool allowlists, MCP servers, and
  extensions. mu adds only a worker's auto-approve flag (local or remote)
  and folder trust for a worktree it made, and skips the flag when the
  command already picks a mode.
- **Output interpretation.** mu does not parse panes for state, facts,
  or tool calls. `--evidence` is recorded as given.

The vendor surface is the frozen harness table (`src/harnesses.ts`: each
of the five harnesses' hook events, keys and flags) plus one lookup:
`--cli <key>` reads `$MU_<KEY>_COMMAND`. Per-role models are a
convention in your shell rc:

```bash
export MU_PI_MINI_COMMAND="pi --model haiku:off"   # → --cli pi_mini
export MU_PI_BIG_COMMAND="pi --model opus:high"    # → --cli pi_big

mu agent spawn worker-1   --cli pi_mini
mu agent spawn reviewer-1 --cli pi_big
```

The skill's [model tiers](../skills/mu/recipes/models.md) are advice to
the agent choosing; mu reads none of it.

### 11. The user is an agent

Every verb, result, error and line of prose is written for a model to
read and act on; only the dashboard is for a human. The measure is how
cheaply an agent reaches the correct next action: tokens read and
written, and the mistakes it cannot make. mu is built on these
rules:

1. **Guarantees are code.** Atomicity, locking, cross-machine merge,
   exact delivery and identity each have a measured failure behind
   them.
2. **A procedure is prose only if it is one sentence and not every
   agent needs it.** Otherwise it is a verb.
3. **Silent code beats taught prose.** A verb costs one `--help` line;
   a guard costs nothing until it fires, then one line.
4. **Errors and hints teach at the decision point**, not in the skill.
   Each is one line, and a `next` is executable as printed.
5. **Accept what models reach for.** A flag, key or column guessed
   repeatedly becomes an alias or a teaching error.
6. **Context is the budget.** Skill, recipes, `--help` and results are
   capped, and tests pin the caps
   ([surface contract](reference/surface-contract.md)).
7. **Promote back.** Prose that models get wrong twice becomes a verb.

The eval harness ([tools/eval/](../tools/eval/README.md)) holds the
line: a change to what an agent sees must be no worse than the
previous surface on the same scenarios ([reports](eval/README.md)).

## What it enables

- **Visible crews.** Spawn agents once and send them work all day. Each
  sits in a pane you can attach to.
- **Isolation.** Each agent gets a git worktree, freed by `mu agent close`.
- **Wakeups without a daemon.** `mu log --tail` and the event-driven
  `mu wait` replace polling.
- **Crash recovery.** The reaper reopens a dead agent's IN_PROGRESS
  tasks with a note.

## What it is not

- **Not an orchestrator.** mu provides primitives. The policy (when to
  spawn, what to assign, when to free) is yours: bash, `jq` over
  `--json`, or an LLM following the bundled skill. There is no workflow
  engine and no `mu run script.ts`. <!-- doc-cli-drift:skip -->
- **Not a remote runtime.** mu records where an agent's places are;
  the link and the harness run the work there.
- **Not a chat protocol.** Agents communicate through notes, claims, and
  the ops log.
- **Not a hidden-subagent runner.** A delegate is an ordinary agent in a
  visible pane: attach, steer, abort, or keep talking to it. It costs one
  pane and one pi process. A hidden subagent is lighter for many tiny
  calls. mu bets that visibility and steering are worth the cost. There
  are no agent types: the brief is plain text. A delegate's answer is
  its task's report, recorded in mu. The one extension-held list with no
  pane is the delegate queue: bounded, cancellable, and parked as
  `refused` (reissuable) when pi quits.
- **DB-only history.** The ops log records rows. It does not revive
  killed panes or removed worktree directories. Reconciliation reports
  ghosts and orphans.

## Key constraints

1. **Agents need a multiplexer** (tmux or Rex). `mu doctor` reports
   the backend. Agent verbs exit 5 when none is reachable; task verbs
   and `mu_delegate` (a child pi process) work without one.
2. **The agent never acknowledges a send.** For pi, the control socket
   confirms that pi accepted the message. On the local `hooks` path, the
   harness's own turn count confirms a paste, or the send reports
   `unknown` and is never resent; a `--host` paste reports `sent`, and
   the next wait or send gate's read of the node confirms it. On the mux
   path, mu confirms only that the text reached the pane and warns when
   it cannot confirm submission. Use `mu wait` or `mu log --tail` to see
   the effect.
3. **Recursion is opt-in.** `mu_delegate` is hidden in agents mu spawned
   (`MU_MANAGED_AGENT`), unless mu started the agent as an orchestrator
   (`mu orchestrate`, `MU_ORCHESTRATOR=1`). That flag never reaches a
   helper: spawn builds every pane's env, a delegate's child pi has it
   removed, and a remote pane unsets it. Workers and delegates have `mu`
   on PATH, but the skill tells them they are not the orchestrator.
4. **Every invocation is short-lived, except two interactive readers.**
   No daemon, no resident state outside SQLite, no background process.
   The exceptions are `mu log --tail` and the dashboard. Both are:
   - owned by a human or parent script and gone when it ends;
   - free of user actions: the dashboard is read-only. `y` copies a
     `mu <verb>` command over OSC 52 and `a` hands the terminal to the
     mux's attach, so every change the operator asks for is a fresh CLI
     call. Its slow tick does what any `mu` invocation does, ambient sync
     (ingest peer ops, flush the local segment), on its own connection.
     It never reconciles or reaps;
   - limited to stdin, stdout, and a poll timer: no sockets or watches.
     The slow tick runs short-lived probes (agent control sockets, mux
     liveness) and ambient sync; the attach handoff runs one foreground
     child that does not outlive the dashboard;
   - TTY-gated: pipes, CI, and `--json` never enter the dashboard, and
     plain `mu state` prints the state document.

   The control socket is not a third exception. The pi process serves it
   and it dies with that process. Any other long-lived process needs its
   own promotion; the [anti-feature pledges](ROADMAP.md#anti-feature-pledges)
   stand.

## What a prior runtime taught us

A council review of mu's design ancestor, a larger internal multi-agent
runtime, found it justified only as a durable coordination control
plane. Its minimal core: sessions, an agent registry, a task graph,
workspace ownership, an event log, wakeups, human approvals, a typed
control API, read-only state cards, and orphan recovery. Everything else
(chat, workflow DSLs, memory, dashboards) had to prove its worth.

mu ships nine of the ten. Approvals are only `mu human-needed`: it
records a person's decision as a task, and nothing enforces one. Below the point where coordination is itself
the work, pi plus manual tmux is more transparent than mu.

Two lessons back the orchestrator-pull remote design. The runtime built
multiplexing, flow control, keepalive and retries above a transport that
already provided them, then deleted them: don't rebuild what the
transport gives. For a local-loop worker, mule's per-caller `serve --stdio`
child coalesces bounded operations from the pi extension, without a
separate batch verb or a shared daemon. A child never dials its parent;
the parent pulls. Tasks injected as prompts and read back through
sentinel markers broke on line wrapping and lost notes: state belongs in
the DB, not in pane text.

Known gaps, none promoted yet: `--evidence` grounds but does not verify,
mutations have no declared idempotency keys except plugin effects (each is
written ahead with a mu-generated key and its exact request, and replayed
by one rule table: [plugins spec](specs/2026-11-09-mu-plugins.md) D4), most
mutations have no dry
run (`workstream teardown`, `task delete`, `agent close`, `db compact`
and `db forget` preview; the rest apply at once), and the `role`
field is stored but not enforced.
