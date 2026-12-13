import { InstallationVersion } from "@/installation/version"
import { Log } from "@/util"

const log = Log.create({ service: "session.telemetry" })

/**
 * Opt-in structured context measurements (context-optimization plan §0). Off
 * unless MIMOCODE_CONTEXT_TELEMETRY is truthy, so the default request path pays
 * one environment lookup and nothing else.
 *
 * Every field below is a count, a token/byte estimate, an id or an enum. Raw
 * prompts, credentials, absolute paths and tool output never reach this module:
 * callers pass scalars only.
 */
export function enabled() {
  const value = process.env["MIMOCODE_CONTEXT_TELEMETRY"]
  return value === "1" || value === "true"
}

/**
 * Deterministic 1-in-N sample (`MIMOCODE_CONTEXT_TELEMETRY_SAMPLE`, default 10)
 * for measurements that cost O(payload) — the component byte estimates. Counters
 * and the finish-boundary usage record are never sampled, so a canary keeps full
 * usage coverage while assembly overhead stays a fraction of a percent.
 */
export function sampled(key: string) {
  if (!enabled()) return false
  const every = Math.floor(Number(process.env["MIMOCODE_CONTEXT_TELEMETRY_SAMPLE"] ?? 10))
  if (!Number.isFinite(every) || every <= 1) return true
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (Math.imul(hash, 31) + key.charCodeAt(i)) | 0
  return Math.abs(hash) % every === 0
}

export function bytes(value: unknown) {
  if (typeof value === "string") return Buffer.byteLength(value)
  if (value === undefined || value === null) return 0
  try {
    return Buffer.byteLength(JSON.stringify(value))
  } catch {
    return 0
  }
}

export function record(event: string, fields: Record<string, unknown>) {
  if (!enabled()) return
  log.info(event, { build: InstallationVersion, ...fields })
}

export type RawUsage = {
  inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number }
  cachedInputTokens?: number
}

/**
 * Missing vs zero. A provider that does not report a cache field and one that
 * reports zero are different facts — only the first is an adapter gap — so an
 * unreported field is `null` here, never a coerced 0. These are the *raw*
 * provider values; the normalized totals live in `Session.getUsage`.
 */
export function cacheReport(raw: RawUsage | undefined) {
  const read = raw?.inputTokenDetails?.cacheReadTokens ?? raw?.cachedInputTokens
  const write = raw?.inputTokenDetails?.cacheWriteTokens
  return {
    cache_read_reported: read ?? null,
    cache_write_reported: write ?? null,
  }
}

const RECOVERED_MAX = 64
const recovered = new Map<string, { kind: string; at: number }>()

function laneKey(sessionID: string, agentID: string | undefined) {
  return `${sessionID}\u0000${agentID ?? "main"}`
}

/**
 * Mark a lane as just recovered (checkpoint rebuild or compaction) so the next
 * request on it can be tagged as the post-recovery first request. Bounded: a
 * lane that never issues another request simply ages out.
 */
export function markRecovered(input: { sessionID: string; agentID?: string; kind: string }) {
  if (!enabled()) return
  const key = laneKey(input.sessionID, input.agentID)
  if (recovered.size >= RECOVERED_MAX && !recovered.has(key)) {
    const oldest = recovered.keys().next().value
    if (oldest !== undefined) recovered.delete(oldest)
  }
  recovered.set(key, { kind: input.kind, at: Date.now() })
}

export function takeRecovered(input: { sessionID: string; agentID?: string }) {
  if (!enabled()) return undefined
  const key = laneKey(input.sessionID, input.agentID)
  const hit = recovered.get(key)
  if (!hit) return undefined
  recovered.delete(key)
  return { recovery: hit.kind, recovery_age_ms: Date.now() - hit.at }
}