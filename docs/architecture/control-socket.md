# Control socket

mu drives a pi agent through a unix socket served by mu's own pi
extension inside the agent's interactive pi. The pane stays pi's TUI,
so a human attached to it shares the same session. There is no
`pi --mode rpc`, no screen scraping and no daemon: the server lives and
dies with the pi process. Overview: [ARCHITECTURE.md](../ARCHITECTURE.md).

## Path derivation

`ctlSocketPath(ws, agent)` (`src/ctl/path.ts`) is
`<state dir>/sock/<ws>/<agent>.sock`. The state dir is
`dirname($MU_DB_PATH)` or the default. If the path exceeds 103 bytes
(the macOS `sun_path` limit), it becomes
`<state dir>/sock/_h/<sha1(ws/agent)[:16]>.sock`. `_h` starts with `_`, which no workstream
name can, so a hashed path never aliases a readable one. The carrier job file
(`<state dir>/carrier/<ws>/<agent>.job`) and the remote socket follow the same rule.

Nothing is stored. Spawn creates the directory (mode 0700), removes any
stale socket file at the path, and injects the path as `MU_CTL_SOCK`
into every pane. Every later verb derives the path again.

## Protocol v1

`src/ctl/protocol.ts` imports nothing from mu, so the extension loads
it standalone. Framing is JSON lines, one request per connection. Every
reply carries `v: 1`; the client (`src/ctl/client.ts`) throws
`CtlVersionError` on anything else.

| op | does |
| --- | --- |
| `hello` | identity plus `ops` (served ops), `features` (`incarnation`, `msgId`, `fence`) and `extVersion` (the mu version the extension was built from) |
| `status` | `state` (`busy` / `idle`), `since`, `runs`, `pending`, pi's `sessionFile` when it has one, `tool` (`{name, since}` of the innermost running tool, `null` when none; absent from older extensions, which reads as unknown), and `model` (`<provider>/<id>`) and `thinkingLevel` (absent from older extensions). With `msgId`, also `msg: { id, accepted, runs?, at? }`: whether that `send`/`fresh`/`interrupt` was accepted (`runs` is the baseline its reply carried) |
| `send` | `pi.sendUserMessage`; when busy, `mode` is `steer` or `followUp` (default). Replies with the `status` fields measured before the dispatch, so `runs` is the baseline for a later `wait` |
| `wait` | resolves on pi's `agent_settled` after `afterRuns`, with the run's `lastText` and pi's `sessionFile`. With `incarnation` that differs from the current one, replies `incarnation mismatch` (plus the current `incarnation`) at once, without waiting |
| `abort` | `ctx.abort()` (pi's Esc) |
| `interrupt` | busy: `ctx.abort()`, wait for `agent_settled` (up to `timeoutMs`), then `pi.sendUserMessage(text)` as a new run; idle: just the send. Replies `wasBusy`, `pending` (measured before the abort) and the `status` fields measured after the settle and before the send, so `runs` is the `wait` baseline for the new run. `timeout`: nothing sent |
| `fresh` | new session plus prompt as one operation, through the internal `/mu-fresh` command; replies once the new run starts; refused with `busy` unless `force` |
| `model` | `model` `<provider>/<id>` (split at the first `/`) and optional `effort` (`off` … `max`), through `ctx.modelRegistry.find()`, `pi.setModel()` and `pi.setThinkingLevel()` (no slash command, so busy or idle; the next model call uses it). Replies the `status` fields, with the resulting `model` and the clamped `thinkingLevel`. Refuses an unknown model and a provider without auth; backs `mu agent model` |
| `command` | `name` `new`, `reload` or `compact` (with optional `instructions`), through the internal `/mu-new`, `/mu-reload`, `/mu-compact` commands, which call `ctx.newSession()`, `ctx.reload()`, `ctx.compact()`. `new` replies once the session is replaced, `reload` after the `session_start` it causes, `compact` when compaction starts or with pi's error (`Nothing to compact ...`). Refused with `busy` unless `force` |

`pi.sendUserMessage` dispatches only extension commands, not pi's
built-in `/new`, `/reload`, `/compact`. Each internal command is an
extension command, triggered with `expandPromptTemplates: true`, and
its handler gets the command context that can replace or reload the
session.

Two additive fields make an ambiguous delivery checkable instead of
resendable (protocol stays v1; an old client sees only extra reply
fields):

- `incarnation`: a string in every ok reply to `hello`, `status`,
  `send`, `fresh`, `interrupt` and `wait`. It is minted once per pi
  process per socket (in the process-global map), so `/new` and `/reload`
  keep it and a pi restart changes it.
- `msgId`: an optional string of 1-64 characters on `send`, `fresh`,
  `interrupt` and `status`. The extension remembers the last 64 it
  accepted, recorded only after the message was dispatched (`send`,
  `interrupt`) or the fresh prompt landed. A longer, empty or non-string
  `msgId` is refused before any side effect.

The CLI side: every ctl `send`, `fresh` and `interrupt` carries a fresh
`msgId` (`newMsgId`) and returns `msgId`, `incarnation` and `runs`
(`SendResult`). A request that was written and got no reply gets ONE
`status {msgId}` probe (5 s): accepted is a success with
`receipt: "confirmed-after-timeout"`; anything else is
`AgentSendIndeterminateError` (exit 1) carrying the `msgId`, whose Next
is `mu agent check <a> <msgId>`. It never resends. Every side-effecting op
(`send`, `fresh`, `interrupt`, `command`, `model`) carries `expectIncarnation`: the caller's
own (a spawn handshake's), else the incarnation its `hello` just named
(`fencedHello`). The extension refuses another incarnation before dispatching
(`incarnation mismatch`, nothing delivered, `AgentReplacedError`), so a
replacement bound at the same socket path gets no prompt, abort or `/new`. An
extension without the `fence` feature ignores the field on `interrupt` and
`command`: there the implicit fence is skipped (degrades), and an explicit
one is refused with `AgentExtensionOutdatedError` (op `fence`), never dropped.
A wait on `agent:<ws>/<a>#<inc>` (or `mu agent wait --inc`)
sends `incarnation` with its `wait`; an `incarnation mismatch` reply, or a
reconnect after a dropped wait that finds another incarnation, raises
`AgentRestartedError` (exit 4) out of `waitForEvents` (a rejected watch
is fatal, never "unknown, poll it"). `abortAgent`'s own wait carries the
status's incarnation too.

These back `mu agent send` (`--fresh`, `--steer`, `--interrupt`, session commands), `mu wait` and `mu agent wait`,
`mu agent abort`, `mu agent model`, the agent state reading, and `mu_delegate`.

## Version skew

A new CLI asks `hello` before it relies on a feature: `send`, `--fresh`
and `--interrupt` need `msgId`, `wait --inc` needs `incarnation`
(`requireFeature`, one hello per verb, never cached on disk). A pi that
loaded an older mu lacks them and the verb refuses before writing, with
`AgentExtensionOutdatedError` (exit 4). Slash commands (`/new`, `/reload`,
`/compact`) are exempt: they carry no receipt. An op the extension does
not serve returns `unknown op: <op>` with its `ops` list and raises the
same error. Its next steps, in order: `mu agent send <a> /reload` when
the extension serves `command`; else
`mu agent close <a>` then the spawn line rebuilt from the agent row
(`agents.command` and `command_source`, machine-local: an explicit
`--command` is replayed verbatim, an env or cli-key command as `--cli`;
a row older than the columns has no spawn line and omits it). `mu doctor`
probes every pi agent's socket (the `ctl` row) and flags an
`extVersion` older than the installed mu or a missing op. Its extension
row reads the live `hello` (`extVersion`, ops, features) from those probes;
with no pi agent to ask it is `unknown`, never inferred from a file.

## Extension lifecycle

`extension/mu-pi.ts` is inert unless `MU_CTL_SOCK` is set.

- pi re-creates extension runtimes per session. The server, the run
  counters and an in-flight `fresh` therefore live in a process-global
  map (`Symbol.for("mu.pi.ctl")`).
- Session replacement (`new`, `resume`, `fork`, `reload`) keeps the
  socket and its connections. Quit closes it.

**Binding never steals a live socket.**

1. If the path already answers, another pi serves it (a nested `pi -p`
   inherited `MU_CTL_SOCK`). The extension leaves it alone and says so
   on stderr. Identity follows the bind: that pi, and one that loses
   the `link()` race, is nested and gets no keep-driving or close
   nudge, though it inherited the agent's `MU_AGENT_NAME`.
   The decision lives in the process-global map, so `/reload` keeps it.
2. Otherwise it listens on a private name in the same directory, sets
   mode 0600, and hard-links that name onto the public path. libuv
   unlinks the listened-on name at close, so the public path must never
   be that name. `link()` fails on an existing path, so a racing pi
   keeps its socket.
3. It records the inode of the public path.

On quit it unlinks the public path only if the inode is still its own,
because another pi may own the path by then. On `session_start`, a
server whose file was deleted or replaced closes and rebinds. That is
how `/reload` recovers a lost socket file.

## No silent fallback

`src/agents/transport.ts` routes sends. `expectsCtl` is true when the
cli key resolves to pi (`pi` or `pi-meta` as argv0), or when a socket
file exists at the agent's derived path. The file case covers
`--cli helper --command "pi-meta ..."`, whose command is not stored.

A pi agent whose socket does not answer raises
`AgentCtlUnreachableError` for send and abort, and reads as `unknown`
with reason `ctl missing` or `ctl refused` for state. mu never pastes
into it or asks murmur instead.

Only non-pi CLIs reach `MuxBackend.sendToPane`, which Rex (a paste event,
then Enter) implements. On tmux, a
send to an agent on the `mux` channel raises `AgentSendUnsupportedError`
(exit 4): tmux has no `sendToPane`. A hook harness on tmux (claude, codex,
cursor-agent, muse) is on the `hooks` channel instead
(`src/channels/hooks.ts`): it clears the input line, makes one bracketed
paste through `MuxBackend.pasteToPane` and submits it. The paste cannot
confirm itself; the pane's OSC 7501 record flipping busy, or the Stop
recorder's settled-turn count rising, within `MU_SEND_ACK_MS` confirms it (neither can tell mu's paste from the user typing in the pane). Otherwise the send is `unknown` and is
never resent. Its interrupt and abort are the harness's Escape, confirmed when the
harness's own record leaves working (none within `--timeout` is exit 5); its
settle is a rise in the Stop recorder's settled turns, whose text is the last
text, or a new `error` record (a failed turn). None of it touches ctl.

A pi agent's `/new`, `/reload` and `/compact [instructions]` go
through the `command` op. Any other slash command to a pi agent raises
`AgentSlashCommandUnsupportedError` (exit 2). Text such as
`/tmp/x.log ...` is a plain prompt, not a slash command. A pi agent
therefore never reaches `capture` or the mux send.

## Remote agents

`mu agent spawn --host <profile>` runs the profile's `shell` template in
the local pane (`src/remote-agent.ts`). The template carries
`-L {local_sock}:{remote_sock}` and puts `MU_CTL_SOCK={remote_sock}` in the
remote env (`{env}`: five whitelisted identity variables, never the local
DB, state or sync dir). `local_sock` is the derived path and `remote_sock`
is `/tmp/mu-<uid>/<ws>/<agent>.sock` (`remoteCtlSocketPath`). mu always
connects to the local path, so local and remote agents share one
transport, and state, send, wait and abort are exact without murmur. The
pane is the transport: its death is the agent's death, and frees the
host's channel.

ssh does not create the local directory, which is why spawn makes it
first. When ssh dies it leaves the local socket file behind. That file
probes `refused`, and `mu agent close` or the reaper deletes it.

## Parent side: `mu_delegate`

`extension/delegate.ts` registers `mu_delegate`, `mu_delegate_reissue`
and `mu_delegate_cancel` in the operator's own pi. They are hidden
when `MU_MANAGED_AGENT` is set (inside a mu-spawned pane, unless
`MU_ORCHESTRATOR=1`) or `MU_DELEGATE=0`. The tools
shell out to the `mu` CLI and keep no state of their own: a call runs
`mu delegates register` (the `kind=delegate` task and call row), then one
`mu agent spawn --next-free --task <task> --attempt <task> --send <text> --json`
(mu picks the free name under its spawn lock, claims the task and journals
the delivery; the send's `runs` is the wait baseline), then one
`mu agent wait --after-runs <runs>` in the background, and finally
`mu delegates finish` (verdict, report and close in one op group). The
answer reaches the model through the orchestrator's settle wait (a
`delegate` event shows that call's report; a wave's, one summary); the
extension sends a pi message only as a one-line **wake** when no settle
wait will show it. `delegateOutcome` (`src/agents/delegate.ts`) maps one
wait result to `done`, `empty`, `error`, `died`, `timeout` or `pending`.
The extension imports nothing from pi; it types pi's API structurally.
The settle reports which answers it showed (`DelegateHandle.delivered`),
so an answer is never shown twice.
With no multiplexer the spawn fails `NoMultiplexerError` (only that
error falls back), and the call runs as `mu delegates run <call-id>
--no-keep` instead: the runner (`src/delegate-process.ts`) drives one
child `pi --mode rpc` over this same ctl socket protocol and finishes the
call itself; its answer is owed to the settle wait like any other. Cancel and quit SIGTERM that run, which cancels the call.
