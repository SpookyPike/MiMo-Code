import { isRecord } from "../util/record"

/**
 * Repairs the malformed `actor` argument shapes models actually emit, so a call
 * that is semantically correct but structurally off still reaches execution
 * instead of dying in schema validation.
 *
 * Repairs, applied in order:
 *  1. a stringified `operation` envelope
 *     (`{"operation":"{\"action\":\"spawn\",...}"}`), including envelopes whose
 *     raw CR/LF/TAB make them invalid JSON until those characters are escaped;
 *  2. operation-scoped keys sitting beside `operation` (a hoisted
 *     `subagent_type`, `task_id`, `variant`, ...), moved into it;
 *  3. a flat bag with no `operation` key at all
 *     (`{"action":"spawn","subagent_type":"general",...}`), defaulting `action`
 *     to `spawn`.
 *
 * Pure and conservative: it never mutates its input, returns the value by
 * reference when no repair applies, and leaves anything it cannot repair
 * untouched so the schema still reports the original error. It never invents
 * or relaxes a value — an unknown `subagent_type` or an unparseable payload
 * still fails validation.
 */
export function coerceActorArguments(value: unknown): unknown {
  if (!isRecord(value)) return value
  return wrapFlatOperation(moveStrayOperationKeys(parseStringifiedOperation(value)))
}

/**
 * Keys each `operation.action` branch declares, without the discriminator.
 *
 * Repair 2 needs this per branch, not just as one flat set: lifting a stray
 * `task_id` into a `status` envelope would move `Unrecognized key: "task_id"`
 * from the root to the envelope, and the model would read the same "that
 * parameter does not exist" out of it. A stray key the selected action cannot
 * honour is dropped instead — it is a parameter that exists but is meaningless
 * here, never a value this code invents. Keys outside every branch are left
 * alone so validation still reports them.
 *
 * The coercion test compares this table against the tool's own schemas, so a
 * branch that gains a parameter fails loudly rather than silently returning to
 * the un-repaired shape.
 */
export const OPERATION_KEYS_BY_ACTION: Record<string, readonly string[]> = {
  spawn: ["description", "prompt", "subagent_type", "model", "variant", "command", "task_id", "output_schema"],
  run: [
    "description",
    "prompt",
    "subagent_type",
    "model",
    "variant",
    "timeout_ms",
    "command",
    "task_id",
    "output_schema",
  ],
  status: ["actor_id"],
  list: ["after"],
  wait: ["actor_id", "timeout_ms"],
  cancel: ["actor_id"],
  send: ["to_session_id", "to_actor_id", "content", "type"],
  models: ["vision", "limit"],
}

/** Every key the `operation` union can carry, the discriminator included. */
export const OPERATION_KEYS: readonly string[] = [
  "action",
  ...new Set(Object.values(OPERATION_KEYS_BY_ACTION).flat()),
].sort()

const OPERATION_KEY_SET: ReadonlySet<string> = new Set(OPERATION_KEYS)

/** Repair 1: parse `operation` when the model stringified the envelope. */
function parseStringifiedOperation(value: Record<string, unknown>): Record<string, unknown> {
  const operation = value.operation
  if (typeof operation !== "string") return value
  const parsed = parseEnvelope(operation)
  // Unparseable: return the value untouched so validation reports the real
  // problem instead of a silently empty envelope.
  if (!parsed) return value
  return { ...value, operation: parsed }
}

const RAW_WHITESPACE_ESCAPES: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" }

function parseEnvelope(text: string): Record<string, unknown> | undefined {
  const direct = tryParseObject(text)
  if (direct) return direct
  // A raw newline/tab inside a JSON string is illegal, and models emit prompts
  // and descriptions with embedded line breaks. Escape them and retry once.
  const escaped = text.replace(/[\n\r\t]/g, (char) => RAW_WHITESPACE_ESCAPES[char] ?? char)
  if (escaped === text) return undefined
  return tryParseObject(escaped)
}

function tryParseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Repair 2: operation-scoped keys sitting beside `operation` move into it. */
function moveStrayOperationKeys(value: Record<string, unknown>): Record<string, unknown> {
  const operation = value.operation
  if (!isRecord(operation)) return value
  const action = operation.action
  const declared = typeof action === "string" ? OPERATION_KEYS_BY_ACTION[action] : undefined
  const moved: Record<string, unknown> = {}
  const rest: Record<string, unknown> = {}
  let stray = false
  for (const [key, entry] of Object.entries(value)) {
    if (key === "operation" || !OPERATION_KEY_SET.has(key)) {
      rest[key] = entry
      continue
    }
    stray = true
    // An explicit nested value wins: the stray key is only dropped, never
    // allowed to override what the envelope already says.
    if (operation[key] !== undefined) continue
    // `action` is the discriminator every branch declares; the rest must be
    // declared by the action this envelope already selected.
    if (declared && key !== "action" && !declared.includes(key)) continue
    moved[key] = entry
  }
  if (!stray) return value
  return { ...rest, operation: { ...operation, ...moved } }
}

/** Repair 3: a flat bag with no `operation` key is wrapped in the envelope. */
function wrapFlatOperation(value: Record<string, unknown>): Record<string, unknown> {
  if ("operation" in value) return value
  if (!("action" in value) && !("subagent_type" in value)) return value
  const { action, ...rest } = value
  return { operation: { action: action ?? "spawn", ...rest } }
}
