// mu — **action context**: the declared attribution a caller tags an action
// with (`--action-id`, `--initiator`, `--on-behalf-of`, `--action-origin`).
//
// Declared, not authenticated: it says who claims to have asked for the
// action and from where, never that they may or did. Existing caller, author
// and actor fields keep their meanings. It rides `op_ctx.action_context` into
// every op the action's scope writes (`ops.action_context`, src/capture.ts) as
// canonical JSON; SQL NULL there means a source that predates the column
// (legacy), JSON `null` an explicit "no context". Both read as `null`.
//
// Leaf module: no import from db.ts, so capture, op-context and logs can use it.

/** `<workstream>/<local id>`. */
export type TaskKey = `${string}/${string}`;

/** Who declared the action. */
export type ActionPrincipal = `mural:${string}` | `user:${string}` | `agent:${TaskKey}`;

/** Where the action came from: one pi turn, or a task. */
export type ActionOrigin =
  | { kind: "thread"; sessionKey: `pi:${string}`; entryId: string }
  | { kind: "task"; task: TaskKey };

export interface ActionContext {
  /** Lowercase UUID; unique on its originating DB. */
  actionId: string;
  initiator: ActionPrincipal;
  onBehalfOf: `user:${string}` | null;
  origin: ActionOrigin | null;
}

/** JSON with every object's keys sorted, arrays in order, no whitespace: one
 *  value has one serialization (the segment CRC and the request hash read it). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** The text stored in `action_context` columns: canonical JSON, `null` when none. */
export function actionContextJson(ctx: ActionContext | null): string {
  return canonicalJson(ctx);
}

/** A stored `action_context` back to its value: SQL NULL (legacy) and JSON
 *  `null` both read as null, and so does text that is not a JSON object. */
export function parseActionContext(text: string | null): ActionContext | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as ActionContext) : null;
  } catch {
    return null;
  }
}
