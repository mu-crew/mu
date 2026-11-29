// A fake hook harness for the `hooks` channel (spec D3, D4, U8), on the native path.
//
// It plays what a real harness does in its pane: its hook events (`emit`, in the
// hook vocabulary tests already use) set the pane's OSC 7501 record (what vtmux
// prints through `display-message`, answered by `fake.tmux`) and, on a Stop, write
// the `hook_turns` row the Stop recorder keeps (src/hook-record.ts) into the test's
// DB. So `readHooksPane` reads it exactly as in production: the record from the
// (mocked) tmux, the settled-turn count and text from the DB, and nothing from
// murmur. It also answers the tmux calls mu makes to its pane: `send-keys C-u`
// clears its input box, `set-buffer` / `paste-buffer` type into it, and `Enter`
// submits it, which fires `prompt_submitted` like a real harness's
// UserPromptSubmit hook (unless `acks` is off). Keys typed while a permission
// dialog is open fire the next event (unless `answers` is off). Escape on a
// running turn does what `onEscape` says: the harness's own `interrupted` (its
// record goes idle), nothing (the turn runs on), or nothing because it only
// closed an overlay. Submitting `freshCommand` starts a new session as
// `freshMode` says: at once (`session_start` clear), on the next prompt, or never
// (a harness that refused it); it fires no `prompt_submitted`.
//
// The record follows the OSC model: one state word (`working`, `idle`, `blocked`
// for a permission dialog, `error` for a failed turn), no record before the
// harness reports one and none after `session_end`. A `turn_stopped` writes the
// Stop row (a turn settled) and the text it carries; one naming a `generation_id`
// that already ended only fills its text in (cursor-agent's text after its stop),
// and a failed turn writes no Stop. `crashed` leaves the record and removes the
// harness from the pane's process tree. tmux argv words are read back as tmux
// reads them (a final `;` is a separator). With `screen` it answers
// `capture-pane` of its pane (a TUI's screen around its input box), and
// `swallowEnters` loses Enters, as a TUI still starting does.
//
// Route the tmux executor through `fake.tmux` (`installMux("tmux", (a) =>
// fake.tmux(a) ?? ...)`): nothing else is installed.

import type { Db } from "../src/db.js";
import { setProcessTableReaderForTests } from "../src/hook-chain.js";
import { recordStop, recordText } from "../src/hook-record.js";
import { FAKE_SERVER_IDENTITY } from "./_verbs-mock.js";

interface Record7501 {
  state: "working" | "idle" | "blocked" | "error";
  kind: string | null;
  msg: string;
  sinceMs: number;
}

export interface FakeHarness {
  readonly paneId: string;
  /** A submitted paste fires `prompt_submitted`. Default true. */
  acks: boolean;
  /**
   * A remote worker (spec D11): its harness runs on another node, so a
   * submitted paste fires nothing here but this. Default null.
   */
  onSubmit: ((text: string) => void) | null;
  /** Keys typed into an open dialog fire `answeredWith`. Default true. */
  answers: boolean;
  /** The event an answered dialog fires. Default `turn_stopped`. */
  answeredWith: string;
  /** What Escape on a running turn does. Default `event`. */
  onEscape: "event" | "silent" | "overlay";
  /** The harness's fresh command. Default `/new`. */
  freshCommand: string;
  /** When the fresh command's new session reports itself. Default `immediate`. */
  freshMode: "immediate" | "first-prompt" | "ignored";
  /** The session new events belong to (a fresh command moves it). */
  readonly session: string;
  /** Every tmux argv mu sent to this pane (and its paste buffers), in order. */
  readonly calls: string[][];
  /** Every text submitted with Enter, in order. */
  readonly submitted: string[];
  /** What sits in the input box now. */
  input: string;
  /**
   * What `capture-pane` of its pane shows, given the input box; null: not
   * answered here (the mock tmux's capture). Default null.
   */
  screen: ((input: string) => string) | null;
  /**
   * Enters lost before the next one submits, as a TUI still starting loses
   * the Enter after a paste; the text stays in the input box. Default 0.
   */
  swallowEnters: number;
  /**
   * Called on every read of the pane's record, with the count of reads so far: side
   * effects timed to a read (a harness that acts only after mu has looked); returning
   * true makes that one read find no record. Default null.
   */
  onRead: ((reads: number) => boolean | undefined) | null;
  /** The OSC record now (undefined: none). */
  record(): Record7501 | undefined;
  /** When the pane's `error` record began (its `state_time`); undefined: it is not in `error`. */
  errorAt(): number | undefined;
  /**
   * Set the record's state with no hook event (and no turn row): the harness going idle or
   * working again. The Stop recorder is not involved.
   */
  go(state: "working" | "idle"): void;
  /**
   * A harness that has not yet taken its first prompt (codex, muse): an idle record, and no
   * turn row (the Stop recorder writes one with the first Stop).
   */
  beforeFirstPrompt(): void;
  /** Fire one hook event, as the harness's hook would. `now` defaults to Date.now(). */
  emit(event: string, fields?: Record<string, unknown>): void;
  /** The state word the pane's status shows (empty: none), as the old pane option did. */
  option(): string;
  /** Answer a tmux call that targets this pane or its buffers; undefined: not ours. */
  tmux(args: readonly string[]): { stdout: string; stderr: string; exitCode: number } | undefined;
}

const OK = { stdout: "", stderr: "", exitCode: 0 };
const SHELL_PID = 100;

export function fakeHarness(root: string, paneId: string, sessionId: string, db: Db): FakeHarness {
  void root;
  let current = sessionId;
  let sessions = 1;
  /** A fresh command a first-prompt harness has taken: the session its next prompt starts. */
  let pendingSession: string | null = null;
  let rec: Record7501 | undefined;
  let session: string | null = null;
  /** The last ended turn's `generation_id`. */
  let generation: string | null = null;
  let crashed = false;
  let reads = 0;
  const keyFor = (): { paneId: string; identity: string | null } => {
    try {
      const row = db
        .prepare("SELECT pane_identity FROM agents WHERE pane_id = ? ORDER BY id DESC LIMIT 1")
        .get(paneId) as { pane_identity: string | null } | undefined;
      return { paneId, identity: row === undefined ? FAKE_SERVER_IDENTITY : row.pane_identity };
    } catch {
      return { paneId, identity: null };
    }
  };
  const buffers = new Map<string, string>();

  const set = (
    state: Record7501["state"],
    now: number,
    kind: string | null = null,
    msg = "",
  ): void => {
    rec = { state, kind, msg, sinceMs: now };
  };

  const apply = (e: Record<string, unknown>): void => {
    const event = String(e.event);
    const sid = typeof e.session_id === "string" ? e.session_id : current;
    const now = typeof e.now === "number" ? e.now : Date.now();
    if (session !== null && sid !== session && event !== "session_start") return;
    if (event === "session_start" && e.source === "compact") return;
    const gen = typeof e.generation_id === "string" ? e.generation_id : null;
    switch (event) {
      case "session_start":
        if (e.source !== "resume" || session === null) {
          session = sid;
          generation = null;
        }
        set("idle", now);
        break;
      case "prompt_submitted":
      case "continued":
        set("working", now);
        break;
      case "permission_requested":
        set(
          "blocked",
          now,
          "permission",
          typeof e.message === "string" ? e.message : "needs permission",
        );
        break;
      case "interrupted":
        set("idle", now);
        break;
      case "turn_stopped": {
        const text = typeof e.text === "string" ? e.text : undefined;
        if (gen !== null && gen === generation) {
          // A named turn that already ended takes only its late text.
          if (text !== undefined)
            recordText(db, keyFor(), { session_id: sid, generation_id: gen, text });
          break;
        }
        recordStop(db, keyFor(), {
          session_id: sid,
          ...(text !== undefined ? { last_assistant_message: text } : {}),
          ...(gen !== null ? { generation_id: gen } : {}),
        });
        generation = gen;
        set("idle", now);
        break;
      }
      case "turn_failed":
        set("error", now, null, typeof e.message === "string" ? e.message : "");
        break;
      case "session_end":
        // Not `/clear`: the harness clears its record.
        if (e.reason !== "clear") {
          rec = undefined;
          session = null;
        }
        break;
      case "crashed":
        crashed = true;
        setProcessTableReaderForTests(
          () => new Map([[SHELL_PID, { pid: SHELL_PID, ppid: 1, started: 1, args: "-zsh" }]]),
        );
        break;
    }
  };

  const fake: FakeHarness = {
    paneId,
    acks: true,
    onSubmit: null,
    answers: true,
    answeredWith: "turn_stopped",
    onEscape: "event",
    freshCommand: "/new",
    freshMode: "immediate",
    get session() {
      return current;
    },
    calls: [],
    submitted: [],
    input: "",
    screen: null,
    swallowEnters: 0,
    onRead: null,
    record: () => rec,
    errorAt: () => (rec?.state === "error" ? rec.sinceMs : undefined),
    go: (state) => set(state, Date.now()),
    beforeFirstPrompt: () => {
      db.prepare("DELETE FROM hook_turns WHERE pane_id = ?").run(paneId);
      session = null;
      generation = null;
      set("idle", Date.now());
    },
    emit(event, fields = {}) {
      apply({ event, session_id: current, now: Date.now(), ...fields });
    },
    option: () => (rec === undefined ? "" : rec.state === "working" ? "working" : rec.state),
    tmux(args) {
      const [verb] = args;
      const target = args[args.indexOf("-t") + 1];
      if (verb === "set-buffer") {
        const name = args[args.indexOf("-b") + 1] ?? "";
        if (!name.startsWith("mu-paste-")) return undefined;
        // The tmux argv parser removes one backslash from a final escaped semicolon.
        const data = (args[args.indexOf("--") + 1] ?? "").replace(/\\;$/, ";");
        fake.calls.push([...args]);
        if (data === "") return { stdout: "", stderr: "no data specified", exitCode: 1 };
        buffers.set(name, (args.includes("-a") ? (buffers.get(name) ?? "") : "") + data);
        return OK;
      }
      if (verb === "delete-buffer") {
        buffers.delete(args[args.indexOf("-b") + 1] ?? "");
        return OK;
      }
      if (verb === "display-message" && target === paneId) {
        const format = args.at(-1) ?? "";
        if (format.startsWith("#{vtmux_version}")) {
          reads += 1;
          const hidden = fake.onRead?.(reads) === true;
          if (rec === undefined || hidden) return OK;
          const kind = rec.kind ?? "none";
          return {
            stdout: `1|on|${rec.state}|${kind}||${rec.state}|${rec.sinceMs}|${rec.msg}\n`,
            stderr: "",
            exitCode: 0,
          };
        }
        // The pane's first process: the harness, or the shell it crashed back to.
        if (format === "#{pane_id}|#{pane_pid}" && crashed)
          return { stdout: `${paneId}|${SHELL_PID}\n`, stderr: "", exitCode: 0 };
        return undefined;
      }
      if (verb === "capture-pane" && target === paneId && fake.screen !== null) {
        fake.calls.push([...args]);
        return { stdout: fake.screen(fake.input), stderr: "", exitCode: 0 };
      }
      if (target !== paneId || (verb !== "send-keys" && verb !== "paste-buffer")) return undefined;
      fake.calls.push([...args]);
      if (verb === "paste-buffer") {
        const name = args[args.indexOf("-b") + 1] ?? "";
        fake.input += buffers.get(name) ?? "";
        if (args.includes("-d")) buffers.delete(name);
        return OK;
      }
      const keys = args
        .slice(args.indexOf("-t") + 2)
        .filter((k) => k !== "--" && k !== "-l")
        .filter((k) => k !== "");
      const literal = args.includes("-l");
      for (const k of keys) {
        if (rec?.state === "blocked") {
          // Any key answers the open dialog; the harness moves on.
          if (fake.answers) fake.emit(fake.answeredWith, { text: "answered" });
        } else if (!literal && k === "C-u") fake.input = "";
        else if (!literal && k === "Escape") {
          if (rec?.state === "working" && fake.onEscape === "event") fake.emit("interrupted");
        } else if (!literal && k === "Enter" && fake.swallowEnters > 0) {
          fake.swallowEnters -= 1;
        } else if (!literal && k === "Enter") {
          const text = fake.input;
          fake.submitted.push(text);
          fake.input = "";
          if (fake.onSubmit !== null) fake.onSubmit(text);
          else if (text === fake.freshCommand) {
            sessions += 1;
            const next = `${sessionId}-${sessions}`;
            if (fake.freshMode === "immediate") {
              fake.emit("session_end", { reason: "clear" });
              current = next;
              fake.emit("session_start", { source: "clear" });
            } else if (fake.freshMode === "first-prompt") pendingSession = next;
          } else if (fake.acks) {
            if (pendingSession !== null) {
              current = pendingSession;
              pendingSession = null;
              fake.emit("session_start", { source: "startup" });
            }
            fake.emit("prompt_submitted");
          }
        } else fake.input += k;
      }
      return OK;
    },
  };
  return fake;
}
