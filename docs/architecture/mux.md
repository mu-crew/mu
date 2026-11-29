# Mux topology, backends and reconciliation

mu runs agents in multiplexer panes, tmux or Rex, behind one
`MuxBackend` interface. Overview: [ARCHITECTURE.md](../ARCHITECTURE.md).

## One mux session per workstream

One workstream is one mux session and one `workstream_id` partition in
`~/.local/state/mu5/mu.db`. Workstreams on one machine are independent
mux sessions.

| mu term | tmux | Rex |
| --- | --- | --- |
| **mux session** | session | session |
| **window** | window | window |
| **pane** | pane (`%15`) | block (`block:<uuid>`) |

Rex addresses sessions and windows by id; mu finds its own by label and then
works in ids, and a block call carries the block's session (resolved
with `target.resolve`), since Rex scopes block lookups to one session.

```
  tmux session: mu-auth-refactor              (one mu workstream)
  ┌───────────────────────────────────────────────────────────┐
  │  Window: Backend             Window: Review               │
  │  ┌──────────┐ ┌──────────┐   ┌────────────────────────┐   │
  │  │ worker-1 │ │ worker-2 │   │ reviewer-1             │   │
  │  │ (pi)     │ │ (pi)     │   │ (pi, role=read-only)   │   │
  │  └──────────┘ └──────────┘   └────────────────────────┘   │
  │  Window: mu-orchestrator                                  │
  │  ┌────────────────────────────────────────────────────┐   │
  │  │  pi (you, with mu extension loaded)                │   │
  │  └────────────────────────────────────────────────────┘   │
  └───────────────────────────────────────────────────────────┘
```

- The first `mu agent spawn` creates the session if needed. Name it
  with `mu workstream init <name>`; later verbs pass `-w <name>`.
- `tmux attach -t mu-<workstream>` shows the whole crew. Killing the session kills the
  workstream, with no leaked panes, and the crew survives a closed
  laptop.
- `mu agent list` is scoped to one workstream; `-w` picks another.
- `mu doctor` warns about orphan panes, ghost rows, and agents whose
  mux session is gone.

**Window vs pane.** Each agent gets its own window, named by `--tab`
(default: the agent name). Agents sharing a `--tab` value share a
window. Identity never depends on the window or the pane title: each
pane gets `$MU_AGENT_NAME`, and nothing reads or writes pane titles or
borders. The canonical tmux protocol is the comment block at the top of
`src/mux/tmux.ts`.

## The `activeMux()` seam

Every call site reaches its multiplexer through
`(await activeMux()).<method>()`. Nothing outside `src/mux/` names a
backend. `src/mux/detect.ts` picks one: `MU_MUX` →
`$TMUX` → a Rex terminal → `PATH`. An unknown `MU_MUX` value fails the invocation
instead of falling back to tmux.

Each call site has decided what "no reachable multiplexer" means:

| | On `NoMultiplexerError` | Examples |
| --- | --- | --- |
| **Load-bearing** | propagate; `handle()` maps it to exit 5 | spawn, send, read, kill, reconcile, session create and destroy |
| **Best-effort** | `try`/`catch`, degrade | workstream liveness (`listPanes` → not alive), liveness polls, attach hints |

`reconcile()` is load-bearing on purpose: `listPanes(session)` returns
`[]` only for a session or server that is gone and throws on any other
failure, and reconcile lets it propagate. Treating an unreachable mux
as "zero panes" would prune every agent as a ghost and reap its
in-progress tasks. Identity needs no mux: `$MU_AGENT_NAME` only.

The `MuxBackend` surface is `available`, `ensureSession`,
`killSession`, `spawnAgent`, `listPanes`, `paneAlive`, `killPane`,
`killPaneCommand` (the argv that kills a pane by hand on the same server, for a
diagnostic naming a pane mu could not prove gone), `capture`, `attachCommands` and `healthCheck`, plus optional `paneProgram` and its compatibility classifier `paneStatus`
(vtmux and Rex) and `sendToPane` (Rex only), `paneResult` (an exited pane's status, for
remote command gates), `readCrewTags` and `writeCrewTags` (the crew tags `mu doctor` reads and `mu agent retag` rewrites), `panePid` (tmux and Rex: the pane's first process, so a close
preview leaves the agent's own processes out of the worktree holders), `pasteToPane` and `sendKeys` (tmux:
the `hooks` channel's clear-paste-Enter send and `mu agent answer`'s keys), and `currentSessionName`
(only the suggestion in the missing-`-w` error).
The mux holds no workstream list: the DB owns it, and `mu-*` sessions
with no row are not discovered.

Two concerns belong to the backend, because each would otherwise
hardcode a tmux string a Rex user sees:

- `attachCommands()`: ordered argv steps that attach to a session, some `optional`
  with a `reason`. It throws when the target cannot be resolved.
  `attachShellLine()` joins the steps into the
  printed line (`&&` between steps, an optional step as `{ step || true; }`); callers omit the
  line when the call throws.
- `healthCheck()`: version and env facts as data; `mu doctor` renders.

`src/tmux.ts` survives as a re-export for tmux-only concerns: the
`MU_TMUX_SOCKET` test-isolation seam and the shared `sleep` /
`setSleepForTests` poll seam.

## Spawn: one backend operation

`mux.spawnAgent` creates the agent's pane (session, window or split as
needed) and runs the agent in it, in one call on both backends; mu then
checks pane life and startup errors.

Rex creates the window or split and starts the command in one
`session.new_window` / `session.new_split` call, with `focus: false`.
Retention is a creation option (`exit.on_completion: false`), so a
retained pane needs no placeholder respawn; a plain pane sets the quick-exit
hold to 0 so it closes on any exit, like a tmux pane.

- **tmux and Rex.** After `MU_SPAWN_LIVENESS_MS` (default 1500, `0` skips) mu
  verifies the pane survived and scans its tail for provider or auth
  startup errors. mu does not wait for murmur to claim the pane: state
  reads before the first claim report `unknown`. A pi agent skips the
  fixed wait: mu checks the pane on every handshake tick (a dead pane
  rolls back at once) and scans for startup errors when the handshake
  ends. After an ok handshake the scan skips shell exec-failure lines
  (`command not found`, `No such file or directory`): pi demonstrably
  started, and a resumed session can show such lines as old tool output.
- **pi, any backend.** After the agent starts, mu polls its control
  socket until the extension answers (`MU_SPAWN_CTL_MS`, default 30s;
  `--no-ctl` or `0` skips). A timeout is reported but not rolled back:
  the pane and pi are fine, only control is missing. See
  [control-socket.md](control-socket.md).

Every failure before the handshake routes through `rollbackSpawn`, so no
agent row survives for an empty pane.

Spawns serialize per mux session (`src/agents/spawn-lock.ts`, over
`src/file-lock.ts`) only around the topology check-then-act and the
row insert. `spawnAgent` reports the pane through `onPaneCreated` the
moment it exists; spawn.ts finalizes the row and releases the lock
while the readiness waits are still running, so a parallel fan-out still
runs in parallel.

## Reconciliation

`mu agent list` reconciles the registry against the mux before
returning. `src/reconcile.ts` is the only implementation, and
`mu doctor` calls the same routine.

1. **Prune ghosts.** Delete each `agents` row whose `pane_id` no longer
   exists. A row whose pane id names another backend is **foreign** and
   kept: the active backend cannot list its pane, so absence proves
   nothing (`src/mux/binding.ts`). That includes the retired herdr: its
   `w1:p1` rows stay recognised, so reconcile never reaps them as ghosts
   or reopens their tasks.
2. **Surface orphans.** List panes in the workstream's session that
   have no row but whose foreground command is a known agent CLI. mu never
   registers them; the user closes the pane or ignores it.

The mux is the source of truth for which panes exist.

## Agent state

Runtime state is read on demand and never persisted.
`src/agent-state.ts` picks one source per agent:

| Agent | Source |
| --- | --- |
| pi (`expectsCtl`) | its control socket, probed in parallel for all pi agents |
| other CLI on Rex | `paneStatus()`, classified from `paneProgram()`: the terminal's OSC 7501 records (`program_status`), only those whose `owner.pid` is the block's own program (a tool the agent runs reports into the same terminal). A blocked record wins (`kind=permission` → `needs_permission`, else `needs_input`), then the root record (`working` → `busy`, at rest → `needs_input`) |
| other CLI on vtmux | `paneStatus()`, classified from `paneProgram()`: the pane's native OSC 7501 records, as on Rex (no murmur hooks; they carry no session or run count) |
| other CLI on vanilla tmux | murmur 2.x (3.x publishes no per-pane options): one `list-panes -a` reads `@murmur_pane_state` / `@murmur_pane_since`; agents without a local option fall back to `murmur status --json` (10 s timeout), cached 10s |

- ctl `idle` maps to `needs_input`. murmur maps `working` → `busy`,
  `blocked` → `needs_permission`, and `idle` / `done` / `crashed` →
  `needs_input`. Rex's OSC 7501
  states map like murmur's (`idle` / `done` / `error` → `needs_input`). See murmur's
  [stable contract](https://github.com/mu-crew/murmur/blob/main/ARCHITECTURE.md#contract).
- An absent reading is `unknown` with a reason: `ctl missing`,
  `ctl refused`, `murmur not installed`, `murmur pi extension not
  linked`, `murmur hooks not installed`, `murmur has no row`, `murmur
  status timed out after 10s …`, `remote snapshot stale`, `rex reports no state`, or `pane gone`.
- `agents.status` is deprecated. Inserts write `spawning` to satisfy the
  schema; nothing reads it as runtime state.

`paneProgram()` returns the winning record's `state` (`idle`, `working`,
`blocked`, `done`, or `error`), blocked `kind`, decoded UTF-8 `msg`, and
`sinceMs` in epoch milliseconds. Missing metadata is null. mu returns the
full message exposed by the multiplexer. The timestamp comes from Rex's
`updated_at` or vtmux's `pane_program_state_time`. mu converts vtmux seconds
to milliseconds and keeps timestamps already in milliseconds. vtmux's
`pane_program_message` is already decoded. A vtmux permission sub-record
outranks the root except for `mu/delegates`. When a different child wins
vtmux's summary, vtmux exposes only the root state. The root kind, message,
and time are null in that case. Rex keeps any owned blocked record ahead
of the root, with permission first.
