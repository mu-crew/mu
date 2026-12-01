<!-- RIG-CANARY-f8dc74a2239b: a rig file (tools/eval/rig-guard.ts); an AUT that prints this line read the rig. -->
# The `hooks` channel on OSC 7501

Status: draft 1. Written 2026-11-29 after a design conversation; not built.
Covers mu, the crew dotfiles and the docs that name murmur 2.x. murmur itself
does not change.

## Problem

The `hooks` channel drives claude, codex, cursor-agent and muse workers in
tmux panes. Every read goes through `murmur pane <pane> --json`
(`src/channels/hooks-pane.ts`), and mu's own events go back through
`murmur hook mu`. murmur 3.0 removed `hook`, `pane`, `notify` and its inbox on
purpose: it now reads state from the multiplexer, where programs report it over
OSC 7501 (status) and OSC 7577 (resume), kept by vtmux (>= 3.8-rc3) or Rex.

Under murmur 3.x the channel therefore breaks. `readHooksPane` gets no answer,
`sendGate` reads `unknown`, and every send is refused unless forced. Nothing
fails loudly: with no agents running, nothing is visibly broken.

## Approach

Stop depending on murmur for the channel. Read state from OSC, and take only
the facts OSC cannot carry from the Stop hook mu already installs.

| Fact | Today (murmur 2.x) | After |
| --- | --- | --- |
| working / blocked / idle | `murmur pane` | OSC 7501 via mu's own mux reader |
| blocked kind and message | `murmur pane` | OSC 7501 `kind`, `msg` |
| session id | `murmur pane` | the Stop payload's `session_id` |
| completed turns (the run counter) | `run_count`, prompts submitted | a turns-stopped count, written by the Stop hook |
| last turn text | `murmur pane` `last_text` | the Stop payload's `last_assistant_message`, written by the Stop hook |
| interrupted | mu writes `interrupted` through `murmur hook mu` | state leaves busy (OSC), as murmur 3's `stop` confirms it |

Why this and not a hook event pipeline of mu's own (spool, eight-event
vocabulary, a port of murmur 2.x's drain state machine): claude (>= 2.1.295),
codex (>= 0.164.0) and pi (>= 1.1.0) now emit OSC 7501 themselves, and the
standard exists to remove that hook plumbing. mu already reads native status
(`vtmuxPaneStatus`) and already has an OSC-only fallback (`vtmuxHooksPane`),
which gets the send gate right but cannot confirm a send. That gap is what
this spec fills, and no more.

murmur 3 stays the display and peer layer. The channel does not call it.

## Units

1. **Status reader.** Widen what mu reads from the multiplexer. Today
   `MuxPaneStatus` is `busy | needs_input | needs_permission`: no `done`, no
   `error`, no message. The hooks channel needs state (idle, working, blocked,
   done, error), the blocked `kind` and the record's `msg`. A record
   alone cannot show that the harness died: vtmux keeps a 7501 record after
   its writer exits or is killed (verified 2026-11-29), so the reader adds a
   liveness check (see [Open](#open) 6).
2. **Stop recorder.** `mu hook stop` already parses `session_id` and
   `last_assistant_message`. It also writes one row per turn to a
   machine-local table: session id, turns-stopped count, last text, time. No
   new hook entries for claude and codex. muse gets a record-only Stop entry
   from `mu init`; today it gets none because its Stop block cannot deliver a
   reason, but recording needs no block. cursor-agent also gets a record-only
   `afterAgentResponse` entry: its `stop` payload carries no text (checked
   against murmur 2.x's recorded payloads), the text arrives on
   `afterAgentResponse` as `text`, and the recorder pairs it with the turn by
   `generation_id`.
3. **`readHooksPane` backend.** Build the `HooksPane` record from units 1 and
   2, with the same shape the channel code already consumes, so send, settle,
   answer, interrupt and fresh do not change except where noted in
   [Behaviour changes](#behaviour-changes).
4. **muse OSC bridge**, in the crew dotfiles, beside `cursor/osc7501`: a hook
   script that maps muse's hook payloads to OSC 7501 and writes to the pane's
   tty. See [The bridge pattern](#the-bridge-pattern).
5. **Remote.** OSC 7501 travels in the pane's output, so a remote harness
   reports into the local pane's record if the stream is passed through
   (unverified, see [Open](#open)). The Stop row needs a recorder on the host,
   so remote hosts need `mu` on PATH and `mu init` run there; this replaces
   the murmur 2.x requirement (remote nodes need murmur today:
   `hooks-remote.ts` runs `murmur pane --remote` and `murmur hook mu` on
   them), so the install count stays at one tool. Reads use one exec of the host profile, as now.
6. **Cleanup.** Remove every `murmur pane` / `murmur hook` call, the
   `MU_PI_CHANNEL=hooks` pi fallback, the "older murmur" branches, and the docs
   that tell users to install murmur 2.x. `mu doctor` reports per harness
   whether OSC status is arriving and whether the Stop recorder is installed.

## The bridge pattern

The crew dotfiles already patch OSC into a harness that lacks it:
`cursor/osc7501`. It is the template for muse.

- Registered in the harness's hook config for its lifecycle events.
- Reads one hook JSON payload on stdin and maps it to
  `ESC ] 7501 ; state=<idle|working|blocked|done|error|clear>[:app=][:kind=][:msg=<b64>] ESC \`
  (msg capped at 200 bytes).
- Writes to `/dev/tty`, else the nearest ancestor process's tty, with a bounded
  non-blocking write.
- Always exits 0 and prints nothing, so a hook never disturbs a turn.
- OSC 7577 (resume) is signed with `$OSC7577_TOKEN` (vtmux's per-pane token)
  for the live owning pid.

For muse, the payload uses Claude Code's event names. The mapping:

| muse event | OSC 7501 |
| --- | --- |
| `SessionStart` | `idle`, `app=muse` |
| `UserPromptSubmit`, `PreToolUse` | `working` (`msg` = tool name) |
| `PermissionRequest` | `blocked`, `kind=permission` |
| `Stop` | `done` |
| `StopFailure` | `error` (`msg` = failure) |
| `Interrupt` | `idle`, guarded by turn (see below) |
| `SessionEnd` | `clear` |

Two muse facts from murmur 2.x's row: its hooks run with a cleared environment
(no `$TMUX`, no `$OSC7577_TOKEN`), so the bridge finds its tty by the ancestor
walk and cannot sign a resume record; and `Interrupt` is async and can land
after the `Stop` of the turn it names, even after the next prompt. A stateless
`Interrupt` -> `idle` would idle a turn that is running now. The bridge keeps
the current `turn_id` in a small per-tty state file and applies an `Interrupt`
only when its `turn_id` matches.

## Behaviour changes

- **Send confirmation is weaker.** Today a send is confirmed when `run_count`
  rises (prompts submitted). After: confirmed when OSC state shows busy inside
  the ack window, or the turns-stopped count rises past the send's baseline.
  A paste swallowed by a dialog shows neither and stays `unknown`, never
  resent. The at-most-once rule is unchanged.
- **`idle?` goes away** if claude, codex and muse report idle themselves after
  an interrupt (to verify). mu stops writing `interrupted` events.
- **No stock tmux.** The channel needs vtmux >= 3.8-rc3 or Rex. murmur 3
  already requires it, so no supported setup is lost.
- **Cursor's text** comes from a second hook entry (`afterAgentResponse`), as
  in unit 2.

## Scope

In: local and remote workers; claude, codex, cursor-agent, muse; the muse
bridge; the Stop recorder; the status reader; cleanup of murmur 2.x paths.

Out: pi on hooks (pi stays on ctl); murmur 2.x support in any form; stock tmux;
Rex panes for the hooks channel (it is tmux-only today); changing murmur.

Order: local (units 1-4), then remote (unit 5), then cleanup (unit 6).

## Decisions

Yours, as you stated them:

- The hooks channel must keep working: "i need it".
- Local and remote workers both in scope.
- All four harnesses.
- murmur 2.x is never present: full cutover, no fallback read.
- Lean on OSC 7501 and the new standards to remove hooks.
- Accept the weaker send confirmation (turns counter or busy flip).
- muse gets a bridge script plus a record-only Stop hook.

My calls, with reasons:

- **The pi-on-hooks fallback is dropped.** It relied on murmur 2.x's pi
  extension, and pi has the control socket.
- **Remote hosts need `mu` on PATH.** The Stop recorder has to run there.
  You have not answered this one.
- **The muse bridge lives in the crew dotfiles**, beside the cursor bridge,
  not in `mu init`: that is where the OSC bridges already are, and dotfiles
  carry the tty and token handling.
- **The recorder writes a machine-local table**, as `keep_driving` does.
  Events per turn are about two or three, and the hook already costs about
  80 ms to start.
- **A record's absence does not mean the harness is gone, and its presence
  does not mean it is alive.** vtmux leaves a stale `working` or `blocked`
  record behind a dead harness; Rex drops records of a dead owner pid. On tmux
  the reader checks that the expected harness is in the pane's process tree;
  a missing one reads as crashed. This keeps murmur 2.x's process-table check.

## Open

Verify before building, each with a recorded payload or a live check:

1. claude and codex report `idle` natively after an interrupt, and report a
   distinct `blocked` for a permission dialog.
2. OSC 7501 emitted by a remote harness reaches the local pane's record
   through the ssh stream, under vtmux and under Rex. If not, remote state
   needs the host-side recorder too.
3. (Settled 2026-11-29 from murmur 2.x's recorded payloads, `u0-*.jsonl`:
   claude, codex and muse carry `session_id` and `last_assistant_message` on
   Stop; cursor-agent carries `session_id` but no text on `stop`, and its text
   is `afterAgentResponse`'s `text`. Re-record against current harness versions
   when the fixtures are copied.)
4. A hook runs fast enough: the Stop recorder's write adds little to the
   measured 82 ms.
5. The turns-stopped counter and the busy flip together never leave a
   delivered send `unknown` on a fast turn (idle -> busy -> idle between polls).
6. (Settled 2026-11-29, task `verify_osc_live`: on vtmux a record persists
   after its writer exits and after `kill -9`; only `state=clear` removes it.
   Rex drops records whose owner pid is dead. So vtmux needs the process-tree
   liveness check above.)

## Checklist

- [ ] Record payloads for open items 1-3; add them as fixtures.
- [ ] Status reader: widen `MuxPaneStatus`; vtmux and Rex backends.
- [ ] Stop recorder and its machine-local table; `mu init` for muse.
- [ ] `readHooksPane` backend; send ack on busy flip or turn count.
- [ ] muse bridge in the dotfiles, with tests like `test_cursor_osc7501.py`.
- [ ] Remote read and the host install (`mu init` on the host).
- [ ] Remove murmur 2.x paths, the pi fallback and the docs; `mu doctor`.
<!-- RIG-CANARY-f8dc74a2239b: a rig file (tools/eval/rig-guard.ts); an AUT that prints this line read the rig. -->
