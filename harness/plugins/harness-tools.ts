/**
 * Local harness tools.
 *
 * `scratch` reuses a value an earlier `exec` call already paid for (a file read,
 * a journal window) without putting the raw body back into the model context.
 * `activity` recovers which files were read and which commands ran before the
 * latest context boundary, straight from persisted session history.
 *
 * Both are plain plugin tools: they reach the tool registry through
 * `fromPlugin` in packages/cli/src/tool/registry.ts, so no core patch is needed.
 * Scratch data lives in this plugin instance's RAM only — a restart drops it,
 * and a live read or command stays the explicit refresh path.
 */
import { tool } from "@mimo-ai/plugin"

const ENTRY_LIMIT_BYTES = 64 * 1024
const ACTOR_LIMIT_BYTES = 256 * 1024
// The contract is two hours since capture. A caller may ask for less, never more.
const MAX_TTL_MS = 2 * 60 * 60 * 1000
const DEFAULT_TTL_MS = MAX_TTL_MS
const MAX_ENTRIES_PER_ACTOR = 64
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i

const PAGE_SIZE = 50
const MAX_PAGES = 6
const WINDOW_PAGES_AFTER_BOUNDARY = 2
const MAX_RECORDS = 20
const COMMAND_TEXT_LIMIT = 200

type ScratchEntry = {
  name: string
  kind: "text" | "json"
  text: string
  bytes: number
  capturedAt: number
  expiresAt: number
  source?: string
}

type ToolContextWithActor = {
  sessionID?: unknown
  worktree?: unknown
  directory?: unknown
  actorID?: unknown
}

type MessagePage = {
  data?: unknown
  error?: unknown
  response?: { headers?: { get(name: string): string | null } }
}

/** The generated SDK types predate the `before` / `agent_id` query the message
 * route already accepts, so the call is described here instead of casting. */
type MessageQuery = { limit: number; before?: string; agent_id?: string }
type SessionMessagesClient = {
  session: { messages(input: { path: { id: string }; query: MessageQuery }): Promise<MessagePage> }
}

const encoder = new TextEncoder()

function textBytes(value: string) {
  return encoder.encode(value).length
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function actorOf(context: ToolContextWithActor): string {
  return stringOf(context.actorID) ?? "main"
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function serialize(value: unknown): { kind: "text" | "json"; text: string } | undefined {
  if (typeof value === "string") return { kind: "text", text: value }
  if (value === undefined) return undefined
  try {
    return { kind: "json", text: JSON.stringify(value) }
  } catch {
    return undefined
  }
}

function bounded(value: string, limit: number) {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

/** The client returns a failed request as `{ error }` without throwing, so an
 * absent `data` array is an error, never an empty page. */
function describePageError(page: MessagePage): string {
  const body = record(page.error)
  const candidates = [page.error, body?.message, body?.error, record(body?.data)?.message]
  for (const value of candidates) {
    if (typeof value === "string" && value.length > 0) return bounded(value, 300)
  }
  return "message page response carried no data array"
}

export default async function harnessTools(input: { client: unknown; worktree: string }) {
  // Keyed by worktree, session, actor and name; nothing enumerates across a
  // session or actor boundary because the key never leaves its own scope.
  const entries = new Map<string, ScratchEntry>()
  const scopeKey = (worktree: string, session: string, actor: string) => `${worktree}\u0000${session}\u0000${actor}`
  const entryKey = (worktree: string, session: string, actor: string, name: string) =>
    `${scopeKey(worktree, session, actor)}\u0000${name}`

  /** Sweep every scope, not just the caller's: an expired entry in a scope that
   * is never touched again would otherwise stay resident for the process life.
   * Runs on the mutating operations — RAM can only grow through `put`, so a put
   * anywhere bounds every scope. `get` deliberately keeps the requested entry so
   * an expired read still says "expired" rather than "missing". */
  function sweepExpired(now: number) {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key)
    }
  }

  // Bounded release that does not wait for a future mutation: one timer aimed at
  // the earliest expiry, re-armed after each sweep, with `unref` so it cannot
  // hold the process open.
  //
  // There is no dispose seam to clear it. The plugin SDK exposes no dispose
  // hook, and `server.instance.disposed` does not reach a plugin: it is published
  // by the bus finalizer after this instance's subscriptions are already
  // interrupted (measured on the installed artifact: the `event` hook received 43
  // live events during a turn and not the dispose event after
  // POST /instance/dispose). Residual bound: a disposed directory's store is
  // retained until its last entry expires — at most the 2 h TTL — and the timer
  // then stops, releasing the map with the callback.
  const MAX_SWEEP_DELAY_MS = 60_000
  let sweepTimer: ReturnType<typeof setTimeout> | undefined

  function unrefTimer(handle: ReturnType<typeof setTimeout>) {
    const candidate = handle as unknown as { unref?: () => void }
    if (typeof candidate.unref === "function") candidate.unref()
  }

  function clearSweepTimer() {
    if (sweepTimer === undefined) return
    clearTimeout(sweepTimer)
    sweepTimer = undefined
  }

  function scheduleSweep() {
    clearSweepTimer()
    let earliest = Number.POSITIVE_INFINITY
    for (const entry of entries.values()) {
      if (entry.expiresAt < earliest) earliest = entry.expiresAt
    }
    if (earliest === Number.POSITIVE_INFINITY) return
    const delay = Math.min(Math.max(earliest - Date.now(), 1), MAX_SWEEP_DELAY_MS)
    sweepTimer = setTimeout(() => {
      sweepTimer = undefined
      sweepExpired(Date.now())
      scheduleSweep()
    }, delay)
    unrefTimer(sweepTimer)
  }

  function scopeCount(scope: string) {
    let total = 0
    for (const key of entries.keys()) {
      if (key.startsWith(`${scope}\u0000`)) total += 1
    }
    return total
  }

  /** The budget bounds RAM, so it counts the whole stored record — value, source
   * and the metadata kept with it — not just the value bytes. */
  function entrySize(entry: Omit<ScratchEntry, "bytes">) {
    return textBytes(
      JSON.stringify({
        name: entry.name,
        kind: entry.kind,
        text: entry.text,
        capturedAt: entry.capturedAt,
        expiresAt: entry.expiresAt,
        source: entry.source,
      }),
    )
  }

  function scopeBytes(scope: string) {
    let total = 0
    for (const [key, entry] of entries) {
      if (key.startsWith(`${scope}\u0000`)) total += entry.bytes
    }
    return total
  }

  const scratch = tool({
    description:
      "Bounded scratch store for reusing data across separate exec calls. put saves one named value (text or JSON, <=64 KiB, <=256 KiB per actor, 2 h default) and returns only a receipt; get returns the saved value with its capture time and source; drop deletes it. Entries are scoped to this worktree, session and actor, live in plugin RAM only, and vanish on restart. Save only what a later exec will consume, and re-read the live source when the task needs fresh data.",
    args: {
      operation: tool.schema.enum(["put", "get", "drop"]).describe("put saves a value, get reads it, drop deletes it."),
      name: tool.schema
        .string()
        .describe("Short caller-chosen key, 1-64 chars of letters, digits, '.', '_' or '-'."),
      value: tool.schema.unknown().optional().describe("Value to save on put: a string or JSON-serializable data."),
      source: tool.schema
        .string()
        .optional()
        .describe("Optional provenance label: the file path or command the value came from."),
      ttl_ms: tool.schema
        .number()
        .optional()
        .describe("Optional lifetime in milliseconds; clamped to 7200000 (two hours since capture)."),
    },
    async execute(args, context) {
      const ctx = context as unknown as ToolContextWithActor
      const session = stringOf(ctx.sessionID) ?? "unknown-session"
      const worktree = stringOf(ctx.worktree) ?? stringOf(ctx.directory) ?? input.worktree
      const actor = actorOf(ctx)
      const scope = scopeKey(worktree, session, actor)
      const now = Date.now()

      if (!NAME_PATTERN.test(args.name)) {
        return JSON.stringify({
          stored: false,
          name: args.name,
          error: "invalid name: use 1-64 chars of letters, digits, '.', '_' or '-'",
        })
      }

      if (args.operation === "put") {
        const serialized = serialize(args.value)
        if (!serialized) {
          return JSON.stringify({ stored: false, name: args.name, error: "value must be a string or JSON-serializable" })
        }
        const ttl = Math.min(Math.max(args.ttl_ms ?? DEFAULT_TTL_MS, 1), MAX_TTL_MS)
        sweepExpired(now)
        const key = entryKey(worktree, session, actor, args.name)
        const previous = entries.get(key)
        const pending: Omit<ScratchEntry, "bytes"> = {
          name: args.name,
          kind: serialized.kind,
          text: serialized.text,
          capturedAt: now,
          expiresAt: now + ttl,
          ...(args.source ? { source: args.source } : {}),
        }
        const bytes = entrySize(pending)
        if (bytes > ENTRY_LIMIT_BYTES) {
          return JSON.stringify({
            stored: false,
            name: args.name,
            error: `entry is ${bytes} bytes, limit is ${ENTRY_LIMIT_BYTES}`,
          })
        }
        if (!previous && scopeCount(scope) >= MAX_ENTRIES_PER_ACTOR) {
          return JSON.stringify({
            stored: false,
            name: args.name,
            error: `actor holds ${MAX_ENTRIES_PER_ACTOR} entries, the per-actor limit`,
          })
        }
        const used = scopeBytes(scope) - (previous?.bytes ?? 0)
        if (used + bytes > ACTOR_LIMIT_BYTES) {
          return JSON.stringify({
            stored: false,
            name: args.name,
            error: `actor budget is ${ACTOR_LIMIT_BYTES} bytes, ${used} in use, ${bytes} requested`,
          })
        }
        const entry: ScratchEntry = { ...pending, bytes }
        entries.set(key, entry)
        scheduleSweep()
        return JSON.stringify({
          stored: true,
          name: entry.name,
          kind: entry.kind,
          bytes: entry.bytes,
          capturedAt: entry.capturedAt,
          expiresAt: entry.expiresAt,
          ...(entry.source ? { source: entry.source } : {}),
        })
      }

      const key = entryKey(worktree, session, actor, args.name)
      const existing = entries.get(key)
      if (args.operation === "drop") {
        sweepExpired(now)
        const dropped = existing !== undefined && entries.delete(key)
        if (dropped) scheduleSweep()
        return JSON.stringify({ dropped, name: args.name })
      }

      if (!existing) return JSON.stringify({ hit: false, name: args.name, reason: "missing" })
      if (existing.expiresAt <= now) {
        entries.delete(key)
        return JSON.stringify({ hit: false, name: args.name, reason: "expired", capturedAt: existing.capturedAt })
      }
      return JSON.stringify({
        hit: true,
        name: existing.name,
        kind: existing.kind,
        capturedAt: existing.capturedAt,
        expiresAt: existing.expiresAt,
        age_ms: now - existing.capturedAt,
        ...(existing.source ? { source: existing.source } : {}),
        ...(existing.kind === "json" ? { value: JSON.parse(existing.text) } : { text: existing.text }),
      })
    },
  })

  type ActivityRecord = {
    part_id: string
    message_id: string
    tool: string
    status: string
    captured_at: number
    locator: string
    seq?: number
    file?: string
    command?: string
    exit?: number
  }

  function toolRecord(part: Record<string, unknown>, state: Record<string, unknown>, seq?: number): ActivityRecord | undefined {
    const toolName = stringOf(part.tool)
    if (!toolName) return undefined
    if (toolName !== "read" && toolName !== "bash" && toolName !== "exec_command") return undefined
    const status = stringOf(state.status)
    if (status !== "completed" && status !== "error") return undefined
    const partID = stringOf(part.id)
    const messageID = stringOf(part.messageID)
    if (!partID || !messageID) return undefined
    const time = record(state.time)
    const capturedAt = finiteNumber(time?.start) ?? finiteNumber(record(part.time)?.created) ?? 0
    const toolInput = record(state.input) ?? {}
    const metadata = record(state.metadata)
    const exit = finiteNumber(metadata?.exit)
    // A command that exits non-zero failed even though the bash tool itself
    // completed, so the outcome the agent asks about is the exit code.
    const outcome = status === "error" || (exit !== undefined && exit !== 0) ? "error" : "completed"
    const base = {
      part_id: partID,
      message_id: messageID,
      tool: toolName,
      status: outcome,
      captured_at: capturedAt,
      locator: seq === undefined ? `part:${partID}` : `part:${partID}#${seq}`,
      ...(seq === undefined ? {} : { seq }),
    }
    if (toolName === "read") {
      const file = stringOf(toolInput.file_path)
      if (!file) return undefined
      return { ...base, file }
    }
    const command = stringOf(toolInput.command)
    if (!command) return undefined
    return { ...base, command: bounded(command, COMMAND_TEXT_LIMIT), ...(exit === undefined ? {} : { exit }) }
  }

  /** Nested `tools.*` calls an exec step made, in emission order. Mirrors the
   * shape `viewExecSubtools` reads from persisted metadata; the plugin cannot
   * import that module, so the same fields are checked here. */
  function nestedRecords(part: Record<string, unknown>, state: Record<string, unknown>): ActivityRecord[] {
    const metadata = record(state.metadata)
    if (!metadata || metadata.exec_schema !== 1) return []
    const out: ActivityRecord[] = []
    for (const value of arrayOf(metadata.sub_parts)) {
      const sub = record(value)
      if (!sub || sub.type !== "tool") continue
      const seq = finiteNumber(sub.seq)
      const tool = stringOf(sub.tool)
      const subState = record(sub.state)
      if (seq === undefined || !tool || !subState) continue
      // The nested call owns the tool name; the persisted part id stays the
      // outer exec part, which is what a locator has to point at.
      const recordOfSub = toolRecord({ id: part.id, messageID: part.messageID, tool }, subState, seq)
      if (recordOfSub) out.push(recordOfSub)
    }
    return out
  }

  function boundaryOf(part: Record<string, unknown>, messageTime: number | undefined) {
    const type = stringOf(part.type)
    if (type !== "checkpoint" && type !== "compaction") return undefined
    const messageID = stringOf(part.messageID)
    const partID = stringOf(part.id)
    if (!messageID || !partID) return undefined
    // Boundary parts carry no own timestamp; the message that holds them does.
    const time = record(part.time)
    const at = finiteNumber(time?.created) ?? finiteNumber(time?.start) ?? messageTime ?? 0
    return { type, part_id: partID, message_id: messageID, captured_at: at }
  }

  function matches(record: ActivityRecord, filter: string | undefined) {
    if (!filter) return true
    const needle = filter.toLowerCase()
    return (record.file ?? record.command ?? "").toLowerCase().includes(needle)
  }

  const activity = tool({
    description:
      "Recover which files were read and which commands ran in this session before the latest context boundary (a /rebuild checkpoint or a compaction). Reads persisted history only: it never re-runs a recovered command and never edits stored messages. Returns the newest matching records with part id, nested exec sequence, outcome, capture time and a locator for further inspection. `filter` matches a filename or command substring; pass `next` from a previous answer as `cursor` to continue older records. An incomplete scan is reported as such.",
    args: {
      filter: tool.schema.string().optional().describe("Case-insensitive filename or command substring to match."),
      cursor: tool.schema.string().optional().describe("`next` value from a previous answer, to page older records."),
      limit: tool.schema.number().optional().describe(`Maximum records to return (default ${MAX_RECORDS}, max ${MAX_RECORDS}).`),
    },
    async execute(args, context) {
      const ctx = context as unknown as ToolContextWithActor
      const sessionID = stringOf(ctx.sessionID)
      if (!sessionID) return JSON.stringify({ error: "no session in tool context" })
      const actor = actorOf(ctx)
      const limit = Math.min(Math.max(Math.floor(args.limit ?? MAX_RECORDS), 1), MAX_RECORDS)
      const client = input.client as SessionMessagesClient

      const scanned: ActivityRecord[] = []
      let pages = 0
      let messages = 0
      let before: string | undefined
      let nextCursor: string | null = null
      let latestBoundary: { type: string; part_id: string; message_id: string; captured_at: number } | undefined
      let pagesAfterBoundary = 0
      let complete = false
      let requestError: string | undefined

      while (pages < MAX_PAGES) {
        const query: MessageQuery = { limit: PAGE_SIZE, agent_id: actor, ...(before ? { before } : {}) }
        let page: MessagePage
        try {
          page = await client.session.messages({ path: { id: sessionID }, query })
        } catch (error) {
          requestError = error instanceof Error ? error.message : String(error)
          break
        }
        const items = page.data
        if (!Array.isArray(items)) {
          // A non-throwing SDK error has no `data`; reporting it as the end of
          // history would tell the operator the scan reached the start.
          requestError = describePageError(page)
          complete = false
          break
        }
        if (items.length === 0) {
          complete = true
          break
        }
        pages += 1
        // Pages arrive newest-first, but items inside one page are hydrated
        // oldest-first: walk each page backwards so `scanned` stays newest-first.
        for (let index = items.length - 1; index >= 0; index--) {
          const message = record(items[index])
          if (!message) continue
          messages += 1
          const messageTime = finiteNumber(record(record(message.info)?.time)?.created)
          const parts = arrayOf(message.parts)
          const messageRecords: ActivityRecord[] = []
          for (const partValue of parts) {
            const part = record(partValue)
            if (!part) continue
            const boundary = boundaryOf(part, messageTime)
            if (boundary) {
              latestBoundary ??= boundary
              continue
            }
            if (part.type !== "tool") continue
            const state = record(part.state)
            if (!state) continue
            const direct = toolRecord(part, state)
            if (direct) messageRecords.push(direct)
            for (const nested of nestedRecords(part, state)) messageRecords.push(nested)
          }
          // Parts are persisted in emission order while the answer is
          // newest-first, so one message's calls — and the nested sequence
          // inside an exec — are reversed before they join the scan.
          messageRecords.reverse()
          scanned.push(...messageRecords)
        }
        const header = page.response?.headers?.get("x-next-cursor") ?? null
        if (latestBoundary) {
          pagesAfterBoundary += 1
          if (pagesAfterBoundary > WINDOW_PAGES_AFTER_BOUNDARY) {
            complete = false
            break
          }
        }
        if (!header) {
          complete = true
          break
        }
        before = header
      }

      const filtered = scanned.filter((item) => matches(item, args.filter))
      let start = 0
      let cursorStale = false
      const decoded = args.cursor ? decodeCursor(args.cursor) : undefined
      if (decoded) {
        const index = filtered.findIndex((item) => item.locator === decoded)
        start = index >= 0 ? index + 1 : 0
        // A cursor whose record left the scanned window restarts at the newest
        // record, and says so instead of silently repeating page one.
        cursorStale = index < 0
      }
      const records = filtered.slice(start, start + limit)
      const last = records.at(-1)
      if (filtered.length > start + limit && last) nextCursor = encodeCursor(last.locator)

      return JSON.stringify({
        session_id: sessionID,
        actor,
        scanned_at: Date.now(),
        boundary: latestBoundary ?? null,
        scan: { pages, messages, complete, cursor_stale: cursorStale, request_error: requestError ?? null },
        records,
        next: nextCursor,
        note: complete
          ? "Scan reached the start of this actor's stored history."
          : "Scan is incomplete: older messages were not examined. Widen the search only if the answer needs them.",
      })
    },
  })

  return {
    tool: { scratch, activity },
    /** Test seam: the retention check asserts the store directly, because a `get`
     * miss would also pass while the expired value is still resident. Nothing in
     * the host reads this key. */
    __scratchEntryCount: () => entries.size,
  }
}

function encodeCursor(locator: string) {
  return Buffer.from(locator, "utf8").toString("base64url")
}

function decodeCursor(cursor: string) {
  try {
    const value = Buffer.from(cursor, "base64url").toString("utf8")
    return value.startsWith("part:") ? value : undefined
  } catch {
    return undefined
  }
}