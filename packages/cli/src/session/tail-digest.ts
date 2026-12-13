import type { CheckpointPart, ToolPart, WithParts } from "./message-v2"
import { Token } from "../util"

/**
 * Post-rebuild tail → compact activity list.
 *
 * The log is rendered as a "# Recent activity" section inside the rebuild
 * context (same user message as the checkpoint body), not as a trailing
 * block. Tool results are dropped by construction — only tool name + args
 * are listed. Synthetic text parts are skipped so harness reminders never
 * look like real user/assistant turns.
 */

const MAX_LINE_CHARS = 240
const MAX_ARG_CHARS = 80
const MAX_LINES = 200

const HEADER = "# Recent activity"
const INTERRUPTED_BANNER = "(tool loop interrupted by rebuild — re-run any tools you still need)"

function truncate(text: string, max: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim()
  if (cleaned.length <= max) return cleaned
  return cleaned.slice(0, Math.max(0, max - 1)) + "…"
}

function formatToolArgs(input: Record<string, unknown> | undefined): string {
  if (!input) return ""
  return Object.entries(input)
    .map(([key, value]) => {
      if (typeof value === "string") return `${key}=${JSON.stringify(truncate(value, MAX_ARG_CHARS))}`
      let raw: string | undefined
      try {
        raw = JSON.stringify(value)
      } catch {
        raw = undefined
      }
      return `${key}=${truncate(raw ?? "[unserializable]", MAX_ARG_CHARS)}`
    })
    .join(", ")
}

function toolLine(part: ToolPart): string {
  const args = formatToolArgs(part.state.input)
  const call = args ? `${part.tool}(${args})` : `${part.tool}()`
  if (part.state.status === "error") return `- ${call} → error: ${truncate(part.state.error, MAX_ARG_CHARS)}`
  if (part.state.status === "pending" || part.state.status === "running") return `- ${call} → interrupted`
  return `- ${call}`
}

export function isBoundaryUser(msg: WithParts): boolean {
  return msg.info.role === "user" && msg.parts.some((p) => p.type === "checkpoint" || p.type === "compaction")
}

export function isRebuildBoundary(msg: WithParts): boolean {
  return msg.info.role === "user" && msg.parts.some((p) => p.type === "checkpoint")
}

/** One rendered activity line and the message it came from (for the omission range). */
type DigestEntry = { line: string; messageID: string }

function digestEntries(tail: readonly WithParts[]): DigestEntry[] {
  const entries: DigestEntry[] = []
  for (const msg of tail) {
    // Never re-digest a prior rebuild/compaction boundary — that folds the
    // previous dump into itself on a second rebuild.
    if (isBoundaryUser(msg)) continue
    // Tail user messages are quoted in the boundary's Recent user input
    // section (and stay live after a legacy boundary); do not also log them.
    if (msg.info.role === "user") continue
    const messageID = msg.info.id
    for (const part of msg.parts) {
      if (part.type === "text" && !part.ignored && !part.synthetic) {
        const text = part.text.trim()
        if (!text) continue
        entries.push({ line: `- ${msg.info.role}: ${truncate(text, MAX_LINE_CHARS)}`, messageID })
        continue
      }
      if (part.type === "subtask") {
        entries.push({ line: `- subtask: ${truncate(part.command ?? part.agent, MAX_LINE_CHARS)}`, messageID })
        continue
      }
      if (part.type === "tool") {
        entries.push({ line: toolLine(part), messageID })
      }
    }
  }
  return entries
}

/** Section body only (header + lines). Empty string when there is nothing to list. */
export function renderTailDigest(tail: readonly WithParts[]): string {
  const lines = digestEntries(tail)
    .slice(0, MAX_LINES)
    .map((entry) => entry.line)
  if (lines.length === 0) return ""
  return [
    HEADER,
    "",
    ...(lines.some((line) => line.includes("→ interrupted")) ? [INTERRUPTED_BANNER, ""] : []),
    ...lines,
  ].join("\n")
}

export type DigestFit = {
  text: string
  /** Activity lines kept. */
  kept: number
  /** Activity lines dropped from the front (oldest) to fit the pool. */
  omitted: number
  /** Message range covering the dropped lines, when any were dropped. */
  range?: { from: string; to: string }
}

/**
 * `renderTailDigest` bounded by an optional token pool
 * (`checkpoint.push_caps.rebuild_optional_total`). The oldest lines go first —
 * the seam framing resumes "the last task" — and the dropped messages are named
 * as an exact range so the sole command or result behind them stays fetchable.
 */
export function renderTailDigestWithin(tail: readonly WithParts[], pool: number): DigestFit {
  const capped = digestEntries(tail).slice(0, MAX_LINES)
  if (capped.length === 0) return { text: "", kept: 0, omitted: 0 }

  const render = (keep: number) => {
    const dropped = capped.slice(0, capped.length - keep)
    const lines = capped.slice(capped.length - keep).map((entry) => entry.line)
    const handle =
      dropped.length > 0
        ? `[Omitted ${dropped.length} earlier activity line${dropped.length === 1 ? "" : "s"} for messages ${dropped[0]!.messageID}..${dropped.at(-1)!.messageID} — use the history tool (operation=around) to read that range.]`
        : ""
    const text = [
      HEADER,
      "",
      ...(lines.some((line) => line.includes("→ interrupted")) ? [INTERRUPTED_BANNER, ""] : []),
      ...(handle ? [handle, ""] : []),
      ...lines,
    ].join("\n")
    return { text, dropped }
  }

  // Walk from the newest line backwards until the pool is spent, then hand the
  // handle its own room back out of the kept lines (it is a few lines' worth).
  let keep = 0
  let cost = 0
  for (let i = capped.length - 1; i >= 0; i--) {
    const next = cost + Token.estimate(capped[i]!.line) + 1
    if (next > pool) break
    cost = next
    keep++
  }
  let out = render(keep)
  while (keep > 0 && Token.estimate(out.text) > pool) {
    keep--
    out = render(keep)
  }

  return {
    text: out.text,
    kept: keep,
    omitted: out.dropped.length,
    ...(out.dropped.length > 0
      ? { range: { from: out.dropped[0]!.messageID, to: out.dropped.at(-1)!.messageID } }
      : {}),
  }
}

function checkpointPart(msg: WithParts): CheckpointPart | undefined {
  if (msg.info.role !== "user") return undefined
  return msg.parts.find((p): p is CheckpointPart => p.type === "checkpoint")
}

/**
 * Legacy rebuild boundaries were stamped at watermark + 1 ms, so they sort
 * before the tail they digest. A boundary appended after its tail is created
 * no earlier than the newest tail message.
 */
function isLegacyBoundary(boundary: WithParts, newest: WithParts): boolean {
  return boundary.info.time.created < newest.info.time.created
}

/**
 * Drop assistant messages in (coveredUpTo, digestUpTo] after a legacy
 * rebuild boundary. A boundary appended after the newest message leaves its
 * tail outside the window, so there is nothing to drop. Older boundaries were
 * stamped at watermark + 1 ms and sort before the tail they digest; such a
 * boundary is recognised from stored data alone: its `time.created` is
 * earlier than that of the `digestUpTo` message. For those, the activity list
 * already sits in the boundary's rebuild context, so this removes the
 * now-redundant verbatim tool/assistant tail while post-insert messages stay
 * live.
 *
 * Filtering by message-id range — not by the boundary's position in the
 * array — so a same-millisecond tail message cannot escape collapse by
 * sorting before the boundary's synthetic time.
 *
 * User-role messages are never dropped: the last user is where turn-boundary
 * reminders (skill catalog, MCP) are persisted, and a file-only or
 * synthetic-only user turn is still an instruction the provider must see.
 * Collapsing it would mark the reminder "already sent" while the provider
 * never receives it.
 */
export function collapseCheckpointTail(msgs: readonly WithParts[]): WithParts[] {
  const boundary = msgs.findLast((m) => m.info.role === "user" && m.parts.some((p) => p.type === "checkpoint"))
  if (!boundary) return msgs as WithParts[]

  const part = checkpointPart(boundary)
  if (!part?.digestUpTo) return msgs as WithParts[]

  const digestUpTo = part.digestUpTo
  const newest = msgs.find((m) => m.info.id === digestUpTo)
  if (!newest || !isLegacyBoundary(boundary, newest)) return msgs as WithParts[]

  const coveredUpTo = part.coveredUpTo
  const live = msgs.filter(
    (m) => m.info.id <= coveredUpTo || m.info.id > digestUpTo || m.info.role === "user",
  )
  if (live.length === msgs.length) return msgs as WithParts[]
  return live as WithParts[]
}
