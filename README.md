# mu

**A small control plane for a crew of AI coding agents working in
parallel.** Agents run in tmux ([vtmux](https://github.com/martintrojer/vtmux))
or [Rex](https://www.superlogical.com/rex) panes you can attach to. Work is a
task DAG in SQLite. Each agent gets its own git worktree.

- **Parallel work that does not collide.** Per-agent git worktrees and a task DAG with
  `blocks` edges keep agents out of each other's way.
- **State that outlives a pane.** One SQLite DB holds agents, tasks,
  owners, notes, and worktrees. An append-only ops log records every
  change, so `mu log --group <group>` shows one action and `mu rebuild`
  replays the whole history.
- **Five first-class agent CLIs, mixed.** pi, Claude Code, Codex,
  cursor-agent and Muse Code each orchestrate and work, side by side in one
  crew, locally and on remote hosts. pi has the exact channel: mu's pi
  extension serves a control socket inside each agent, so send, state, wait,
  and abort are exact, locally and over ssh. The other four are driven by
  paste and read from their own hook events, confirmed by the turn count.
  Each pane stays the agent's normal TUI.
- **Two first-class multiplexers.** The same verbs drive a crew in vtmux
  or in Rex. Both keep the OSC 7501/7577 records that pi, Claude Code and
  Codex emit, so mu reads every agent's state straight from the terminal;
  pi stays exact over its control socket on both. Rex limits (lease and
  plugin job views are tmux-only; attach switches Rex.app) are in
  [backends](docs/guide/backends.md).
- **Placement per agent.** One crew can mix local workers, remote
  workspaces and remote loops. The DB stays local. See
  [placement](docs/guide/placement.md).
- **One wait.** `mu wait` blocks until the first event you own (closed,
  settled, needs you, dead, stalled) and prints one JSON result with a
  `resume` command. In pi, the extension runs it for you, and in Claude
  Code, Codex and cursor-agent mu's Stop hook does, so an orchestrator
  keeps driving until nothing is owed.
- **Recorded checks.** A `mu_delegate` call is a fresh-context helper
  recorded as a task with a durable id; with no multiplexer it runs as a
  child pi. The other harnesses check with their own subagents, and
  `mu task check` records each one and its verdict.
- **A capped skill.** One `mu` skill (under 600 words) and thirteen short recipes,
  checked by an eval matrix (`tools/eval`). `mu --help` holds the rest.

Every read path has `--json`, and every change goes through a typed CLI
verb. See [What mu is not](#what-mu-is-not).

**Status:** 6.x. Upgrading from 5.x (herdr retired, a breaking SDK change)
or older? Read [How to upgrade mu](docs/guide/upgrade.md) before you install.

## Install

```bash
npm i -g @mu-crew/mu
pi install npm:@mu-crew/mu   # pi: extension (control socket, mu_delegate), the mu skill, recipe prompts
npm i -g @mu-crew/murmur@2 && murmur init   # optional, murmur 2.x only: hook entries for Claude Code, Codex, cursor-agent, Muse Code (3.x writes none)
mu init                      # Claude Code, Codex, cursor-agent: mu's Stop hook entry, skill (prompt skills: not Codex)
mu doctor
```

Install only what your harnesses need: the pi package for pi, `mu init` for
the others, plus (for hook-confirmed sends) `murmur init` from
[murmur](https://github.com/mu-crew/murmur) 2.x (`@mu-crew/murmur@2`).
Each `init` touches only entries it wrote. Read
[Run mu with other agent CLIs](docs/guide/other-agent-clis.md) before the
first non-pi crew: it covers each harness's setup, pinning which `mu` it runs,
and what the `hooks` channel lacks against pi.

You need:

- Node 22.12–26 (see `.nvmrc`).
- tmux ≥ 3.0 or [Rex](https://www.superlogical.com/rex) for agents
  ([choosing one](docs/guide/backends.md)). `mu doctor` reports which one
  is active. Without any, task verbs
  and pi's `mu_delegate` still work (a delegate runs as a child pi).
- One or more of pi, Claude Code, Codex, cursor-agent and Muse Code (any
  other agent CLI works on Rex, with less).
- git on `PATH` for `--worktree`.

[murmur](https://github.com/mu-crew/murmur) is optional for pi agents.
On **vtmux >= 3.8-rc3** with `set -s vtmux-program-status on` and
`set -s vtmux-program-resume on`, mu reads each pane's own OSC 7501 report
natively (`paneStatus()`): Claude Code and Codex send one, pi too, and
Cursor is bridged by a small hook. That gives pane state and the send gate
without murmur hooks; confirmed sends, `--fresh`, `mu wait` turn settles and
`CLOSE:` blocks for claude, codex, cursor-agent and muse still need
murmur 2.x's hook entries (`murmur init`; murmur 3.x installs none and has no
`murmur pane`). On Rex it is the same report.

**Vanilla tmux 3.8** drops OSC 7501 and OSC 7577. pi workers still work fully
through pi's `ctl` socket (only the `mu/delegates` window-tab glyph is absent).
Claude Code, Codex, cursor-agent and Muse Code degrade to `state: unknown`
(a send needs `--force`, a wait never sees them finish, stall detection never
fires) unless you run murmur 2.x (branch `release/2.x`) and its hook entries
(`murmur init`), or switch to vtmux or Rex.

Updating, upgrading from 4.x or 3.x, and running from a checkout:
[How to upgrade mu](docs/guide/upgrade.md).

## Quick start

Run this inside tmux or Rex, in a git repository:

```bash
mu workstream init auth                             # every verb below names it with -w
mu task add design_auth -w auth --title "Design auth" --impact 80 --effort-days 2
mu task add build_auth  -w auth --title "Build auth"  --impact 80 --effort-days 5 --blocked-by design_auth
mu agent spawn worker-1 -w auth --worktree
mu task claim design_auth -w auth --for worker-1
mu agent send worker-1 -w auth --fresh 'Do task design_auth. Close it with evidence.'
mu wait task:design_auth -w auth   # one JSON result; exit 7 = worker needs you
mu workstream teardown auth                         # preview (rev=<n>); apply with --if <n>
```

For one helper, ask pi to delegate (`mu_delegate` ships in the pi
package), or spawn into the reserved `scratch` workstream:
`mu agent spawn scout-1 -w scratch`. Another harness uses its own subagent
and records the check with `mu task check`.

Run `mu` with no arguments for the read-only dashboard. It has six tabs
(Overview, Tasks, DAG, Agents, Log, Attention), with a count of what needs
a human on top: a dead or stalled worker, one waiting on a permission or on
input, a `human-needed` task, a refused delegate call. `!` lists them all
on the Attention tab.

![The mu dashboard: a payments workstream with a dead worker, one waiting on a permission, one stalled on a tool, and a human-needed task.](docs/img/tui-dashboard.png)

## Ultrathink, the mu way

Long agent runs fail in two ways: the agent stops at 35 of 50 items and
calls it done, and it grades its own work generously. The fix is to
take the plan out of the agent's head, fan the work out to fresh
agents, and have other agents try to refute each result before it
counts. Claude Code's ultracode does this with a hidden script. mu does
it in the open:

- **The plan is the DAG.** Every unit, review gate, finding and round
  is a task before an agent spawns. `mu state` shows 35 of 50 done, so
  nobody can declare victory early.
- **Findings are tasks.** A reviewer records each problem as a task in
  triage ([findings](skills/mu/recipes/findings.md)), and it blocks the
  review until someone accepts it as work or closes it rejected or
  duplicate. The graph holds the whole review.
- **Checks are calls.** Refuters, claim checkers and judges are
  [delegate calls](skills/mu/recipes/tasks-or-calls.md) in pi, and native
  subagents recorded with `mu task check` elsewhere: fresh agents, ideally
  on another model, whose verdicts land on the task they judged. A 50-unit run adds about 50 units, 50 review gates and the
  findings that survive, not a task per check.
- **Every agent is attachable.** Attach to any worker, reviewer, or judge
  in its pane mid-run and steer it.
- **Nothing lives only in a context window.** Verdicts, evidence, and
  stop rules are task notes. The run survives compaction, crashes, and
  a new orchestrator.

Not every review needs a record. Reviewing someone's PR or a doc runs
as delegates only: findings come back in their answers, and nothing
enters your workstream's task graph. Each call is still a task in
`scratch` (its prompt and answer), which syncs like any task.

Ask your orchestrator to *ultrathink* a job, and it follows the
[orchestrator loop](skills/mu/recipes/orchestrator-loop.md): every unit,
review and round is a task, and checks are calls. The recipes it composes
you can also use on their own:

| Recipe | Shape |
| ------ | ----- |
| [orchestrator-loop](skills/mu/recipes/orchestrator-loop.md) | dispatch, wait, merge; also sweeps and loops until a stop rule holds |
| [adversarial-review](skills/mu/recipes/adversarial-review.md) | a review gate per unit: a fresh agent tries to reject it before it ships |
| [findings](skills/mu/recipes/findings.md) | reviewers record findings, one refuter call per finding, report from the graph |
| [tasks-or-calls](skills/mu/recipes/tasks-or-calls.md) | refuters, judges and checkers as delegate calls |
| [course-correct](skills/mu/recipes/course-correct.md) | a periodic look at whether a long job is on course |
| [move](skills/mu/recipes/move.md) | move a workstream to another machine |

In pi, the package adds them as commands: `/ultrathink <job>`,
`/mu-research <question>`, `/mu-review [target]`, `/mu-refute <scope>`,
`/mu-tournament <task>`, `/mu-rules-audit [target]`,
`/mu-debug <symptom>`, `/mu-sweep <change>`, and `/mu-until <stop rule>`.
`mu init` installs the same prompts as skills of the same names for Claude
Code and cursor-agent (`/mu-review`), which only you can start. Codex gets
none: it has no verified way to keep a skill from its model.

All recipes, including the orchestrator loop and remote workers, are
in [skills/mu/recipes/](skills/mu/recipes/).

## What mu is not

- **Not a hidden subagent.** Every agent, including a one-off
  `mu_delegate` helper, is an ordinary agent you can steer, abort, or keep
  talking to, in a pane you can attach to (with no multiplexer, a child
  pi and a task record). That costs a pi process per agent; for many tiny
  calls a hidden subagent is lighter. See
  [the comparison](docs/guide/delegate.md#delegates-vs-hidden-subagents).
- **Not a workflow engine.** No DSL, no hidden plan, no script runner.
  The plan is the task DAG; recipes are instructions an agent follows,
  and every step is a CLI verb.
- **Not a model router.** mu does not pick models, thinking levels, or
  tools. Pass them in the spawn command (`--cli pi_big`, `--model <id>`).
- **Not a chat bus.** Agents coordinate through task notes, claims, and
  the ops log, not messages to each other.
- **Not a daemon or a service.** No background process, config file, web
  UI, or RPC. State is one SQLite file; sync rides on ordinary commands.
- **Not a test runner or a judge.** `--evidence` records what an agent
  observed; checking it is the orchestrator's job, and the recipes say how.

The full list, with reasons: [VISION § What it is not](docs/VISION.md#what-it-is-not)
and [ROADMAP § Anti-feature pledges](docs/ROADMAP.md#anti-feature-pledges).

## Documentation

- [Getting started](docs/guide/getting-started.md): the first
  workstream, end to end. Start here.
- [User guide](docs/guide/README.md): how-tos for dispatch, remote
  workers, sync, and recovery.
- [skills/mu/SKILL.md](skills/mu/SKILL.md): what an orchestrating
  agent reads. [skills/mu/recipes/](skills/mu/recipes/) holds the
  recipes it points to, such as
  [remote workers](skills/mu/recipes/remote-workers.md).
- [ARCHITECTURE.md](docs/ARCHITECTURE.md) and
  [docs/architecture/](docs/architecture/): the module map and deep
  dives.
- [VISION.md](docs/VISION.md): the design pillars.
  [ROADMAP.md](docs/ROADMAP.md): what is next and what is rejected.
- [VOCABULARY.md](docs/VOCABULARY.md): canonical terms.
- [CHANGELOG.md](CHANGELOG.md): release notes.

`mu <verb> --help` is the reference for every flag.

## License

MIT. Part of [mu-crew](https://github.com/mu-crew). Written mostly by AI
coding agents, with a human reviewing what ships.
