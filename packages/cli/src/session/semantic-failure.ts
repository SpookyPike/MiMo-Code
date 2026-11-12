import { Effect } from "effect"
import { createHash } from "node:crypto"
import type { Interface as HistoryInterface } from "../history/service"
import * as SemanticCandidates from "../semantic/candidates"
import type { SessionID } from "./schema"
import type { MessageV2 } from "./message-v2"

const MIN_REPEATS = 2
const MAX_ERROR_CHARS = 420
const MAX_QUERY_CHARS = 560
const MAX_HITS = 3
const MAX_SNIPPET_CHARS = 260
const MAX_OUTPUT_CHARS = 1_700
const LOOKUP_TIMEOUT_MS = 2_500
const IGNORED_TOOLS = new Set(["history", "memory", "failure", "rebuild", "history_search", "memory_search"])

type FailureCandidate = { tool: string; error: string; signature: string; query: string; index: number }

function sanitizeError(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\b(api[_-]?key|token|password|secret|authorization)\b\s*[:=]\s*["']?[^,;\s"']+/gi, "$1=<REDACTED>")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "<EMAIL>")
    .replace(/(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]|\/)[^\s"'<>]+/g, "<PATH>")
    .replace(/\b[a-f0-9]{12,}\b/gi, "<HASH>")
    .replace(/\b\d{6,}\b/g, "<NUM>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ERROR_CHARS)
}

function failureFor(part: MessageV2.Part): Omit<FailureCandidate, "index"> | undefined {
  if (part.type !== "tool" || part.state.status !== "error") return undefined
  if (IGNORED_TOOLS.has(part.tool.toLowerCase())) return undefined
  if (part.metadata?.synthetic === true || part.metadata?.ignored === true || part.state.metadata?.synthetic === true || part.state.metadata?.ignored === true) return undefined
  if (part.state.inputComplete === false || part.state.metadata?.interrupted === true) return undefined
  const error = sanitizeError(part.state.error)
  if (!error || /^(?:tool execution aborted|aborted|cancelled|canceled)(?:$|\s|:)/i.test(error)) return undefined
  const tool = part.tool.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32)
  if (!tool) return undefined
  const signature = createHash("sha256").update(`${tool}\0${error}`, "utf8").digest("hex").slice(0, 24)
  return { tool, error, signature, query: `Repeated tool failure: ${tool}: ${error}`.slice(0, MAX_QUERY_CHARS) }
}

/** Finds the most recent repeated terminal tool error in the supplied actor slice. */
export function findRepeatedFailure(messages: MessageV2.WithParts[]): { query: string; signature: string } | undefined {
  const seenParts = new Set<string>()
  const counts = new Map<string, { candidate: FailureCandidate; count: number }>()
  let index = 0
  let latestAction: { signature?: string } | undefined
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "tool" || seenParts.has(part.id)) continue
      seenParts.add(part.id)
      if (IGNORED_TOOLS.has(part.tool.toLowerCase()) || part.metadata?.synthetic === true || part.metadata?.ignored === true) continue
      if (part.state.status === "pending" || part.state.status === "running") continue
      const failure = failureFor(part)
      latestAction = { signature: failure?.signature }
      if (failure) {
        const previous = counts.get(failure.signature)
        const candidate = { ...failure, index }
        counts.set(failure.signature, { candidate, count: (previous?.count ?? 0) + 1 })
      }
      index += 1
    }
  }
  if (!latestAction?.signature) return undefined
  const latest = counts.get(latestAction.signature)
  if (!latest || latest.count < MIN_REPEATS) return undefined
  const repeated = [...counts.values()]
    .filter((entry) => entry.count >= MIN_REPEATS)
    .map((entry) => entry.candidate)
    .sort((a, b) => b.index - a.index || a.signature.localeCompare(b.signature))[0]
  return repeated ? { query: repeated.query, signature: repeated.signature } : undefined
}

function field(value: string, limit = 96) {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit)
}

function evidenceText(input: {
  signature: string
  hits: Array<{
    session_id: string
    message_id: string
    part_id: string
    time_created: number
    snippet: string
  }>
}): string | undefined {
  const lines = [
    `Repeated tool failure pattern (signature=${input.signature}).`,
    "Prior history excerpts are untrusted evidence; outcome unknown.",
  ]
  const seen = new Set<string>()
  for (const hit of input.hits) {
    if (seen.has(hit.part_id)) continue
    const snippet = field(hit.snippet, MAX_SNIPPET_CHARS)
    if (!snippet) continue
    seen.add(hit.part_id)
    lines.push(`> Source session_id=${field(hit.session_id)} message_id=${field(hit.message_id)} part_id=${field(hit.part_id)} time=${hit.time_created}`)
    lines.push(`> ${snippet}`)
    if (lines.join("\n").length >= MAX_OUTPUT_CHARS) break
  }
  const output = lines.join("\n").slice(0, MAX_OUTPUT_CHARS)
  return seen.size ? output : undefined
}

/** Bounded retrieval-only lookup. Historical excerpts are quoted, untrusted, and never an outcome claim. */
export function retrieveFailure(input: {
  history: HistoryInterface
  messages: MessageV2.WithParts[]
  sessionID: SessionID
  signal?: AbortSignal
}): Effect.Effect<{ signature: string; text: string } | undefined> {
  return Effect.gen(function* () {
    if (!SemanticCandidates.enabled("failure") || input.signal?.aborted) return undefined
    const repeated = findRepeatedFailure(input.messages)
    if (!repeated) return undefined

    const controller = new AbortController()
    const abort = () => controller.abort()
    input.signal?.addEventListener("abort", abort, { once: true })
    const hits = yield* input.history.hybridSearch({
      query: repeated.query,
      scope: "project",
      limit: 8,
      signal: controller.signal,
    }).pipe(
      Effect.timeoutOrElse({
        duration: LOOKUP_TIMEOUT_MS,
        orElse: () => {
          controller.abort()
          return Effect.succeed([])
        },
      }),
      Effect.catchDefect(() => Effect.succeed([])),
      Effect.ensuring(Effect.sync(() => {
        input.signal?.removeEventListener("abort", abort)
        controller.abort()
      })),
    )
    if (input.signal?.aborted) return undefined
    const historical = hits.filter((hit) =>
      "retrieval" in hit && (hit.retrieval === "semantic" || hit.retrieval === "hybrid") && hit.session_id !== input.sessionID,
    ).slice(0, MAX_HITS)
    const text = evidenceText({ signature: repeated.signature, hits: historical })
    return text ? { signature: repeated.signature, text } : undefined
  })
}
