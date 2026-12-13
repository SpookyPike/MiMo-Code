import { NodePath } from "@effect/platform-node"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { Cause, Duration, Effect, Layer, Option, Schedule, Context } from "effect"
import path from "path"
import type { Agent } from "../agent/agent"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { Identifier } from "../id/id"
import { Log } from "../util"
import { ToolID } from "./schema"
import { TRUNCATION_DIR } from "./truncation-dir"
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_BYTES,
  MAX_LINES,
  MAX_OUTPUT_TOKENS_CEILING,
  fitTokenBudget,
  headBytes,
  previewToolOutput,
  tailBytes,
  type PreviewOptions,
  type PreviewResult,
} from "./preview"

export {
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_BYTES,
  MAX_LINES,
  MAX_OUTPUT_TOKENS_CEILING,
  fitTokenBudget,
  headBytes,
  previewToolOutput,
  tailBytes,
}
export type { PreviewResult }
export type Options = PreviewOptions

const log = Log.create({ service: "truncation" })
const RETENTION = Duration.days(7)
/**
 * A pinned original is cited evidence, so it outlives the spool — but it is not
 * immortal, because that would turn the spool into a permanent store. What
 * actually bounds it:
 *
 * 1. `releaseSession` unpins everything a deleted session owned. It is wired to
 *    `Session.Event.Deleted` from `tool/registry.ts`.
 *    LIMITATION: that event only publishes when an instance exists
 *    (`session/session.ts` guards it with `hasInstance`), so a session removed
 *    while no instance is loaded (a bare DB edit, an external prune) releases
 *    nothing and falls through to bound 2.
 * 2. This retention window, applied to pinned entries too.
 *
 * `PINNED_WARN_BYTES` is a *disk-usage warning threshold*, not a cap: it evicts
 * nothing. Pinned evidence is never deleted *before* the retention window above
 * (that 84-day bound does apply to pinned entries) — within it, reproducibility
 * requires the original to survive until its session is deleted or the evidence
 * is exported.
 *
 * ponytail: the upgrade path is oldest-first eviction of pinned originals, and it
 * needs an export/archive step first so eviction cannot drop the only copy.
 * Until that exists, warn loudly instead of deleting silently.
 */
const PINNED_RETENTION = Duration.days(84)
const PINNED_WARN_BYTES = 2 * 1024 * 1024 * 1024

export const DIR = TRUNCATION_DIR
export const GLOB = path.join(TRUNCATION_DIR, "*")

/** Sidecar suffix: `<spool file>.json` carries the immutable-original record. */
const RECORD_SUFFIX = ".json"

export type Result = { content: string; truncated: false } | { content: string; truncated: true; outputPath?: string }

/**
 * Provenance for one retained original. Deliberately no command text or output
 * bytes: the record is metadata for retention and verification, not a second
 * copy of evidence that may hold credentials.
 */
export interface OriginalMeta {
  tool?: string
  agent?: string
  sessionID?: string
  messageID?: string
  callID?: string
  exit?: number | null
}

export interface Original extends OriginalMeta {
  /** Absolute path of the immutable original. The stable retrieval handle. */
  path: string
  bytes: number
  /** SHA-256 of the raw bytes as written; re-checked by `verify`. */
  sha256: string
  created: number
  /**
   * Referenced by a retained result. A pinned original outlives the 7-day
   * spool: it is evidence a later session can cite, so only an explicit
   * `unpin` (session deleted or evidence exported) may release it.
   */
  pinned: boolean
  /** Free-form owner of the pin, e.g. `session:ses_x message:msg_y`. */
  ref?: string
}

export interface Range {
  /** Byte offset into the original. Defaults to 0. */
  offset?: number
  /** Maximum bytes to return. Defaults to the rest of the file. */
  limit?: number
}

const NOT_RETAINED =
  "(the full output could not be retained on disk, so this preview is all that survives; narrow the command if you need the rest)"

function recordPath(file: string) {
  return `${file}${RECORD_SUFFIX}`
}

function causeError(cause: unknown) {
  return cause instanceof Error ? cause : new Error(String(cause))
}

/** Timestamp of a spool entry, tolerating the sidecar suffix. */
function stamp(entry: string) {
  const name = entry.endsWith(RECORD_SUFFIX) ? entry.slice(0, -RECORD_SUFFIX.length) : entry
  return Identifier.timestamp(name)
}

/** SHA-256 of raw bytes, streaming so a large spill is never held in memory. */
function hashFile(file: string) {
  return Effect.tryPromise({
    try: () =>
      new Promise<string>((resolve, reject) => {
        const hash = createHash("sha256")
        const stream = createReadStream(file)
        stream.on("data", (chunk) => hash.update(chunk))
        stream.on("error", reject)
        stream.on("end", () => resolve(hash.digest("hex")))
      }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
}

export interface Interface {
  readonly cleanup: () => Effect.Effect<void>
  /**
   * Writes the full text — or the raw bytes, when the caller has them — to a
   * fresh file under the truncation directory and returns its path. The
   * immutable-original record (size, hash, provenance) is written alongside it.
   */
  readonly write: (content: string | Uint8Array, meta?: OriginalMeta) => Effect.Effect<string, Error>
  /**
   * Same preview as `previewToolOutput`; when truncated, writes the full text
   * to the truncation directory and appends the tool-result file-path hint.
   */
  readonly output: (text: string, options?: Options, agent?: Agent.Info) => Effect.Effect<Result>
  /**
   * Seals a file the caller wrote itself (the streaming shell spill) with the
   * same record: size, hash and provenance. Failures are logged, never fatal —
   * an unsealed original is still readable, just unverified and unpinned.
   */
  readonly seal: (file: string, meta?: OriginalMeta) => Effect.Effect<Original | undefined>
  /** Reads the record of an original, if it has one. */
  readonly original: (file: string) => Effect.Effect<Original | undefined>
  /** Pins an original so cleanup keeps it past the spool retention window. */
  readonly pin: (file: string, ref?: string) => Effect.Effect<void>
  /** Releases a pin — call when the retaining session is deleted or exported. */
  readonly unpin: (file: string) => Effect.Effect<void>
  /**
   * Releases every pin owned by a session. Wired to `session.deleted`: once the
   * retaining session is gone, its evidence reverts to the ordinary spool
   * window instead of living forever.
   */
  readonly releaseSession: (sessionID: string) => Effect.Effect<number>
  /** Recomputes the hash and compares it with the recorded one. */
  readonly verify: (file: string) => Effect.Effect<boolean>
  /** Exact byte range of an original, with the recorded hash to check it against. */
  readonly read: (file: string, range?: Range) => Effect.Effect<Original & { text: string } | undefined>
  /** Disk usage of the spool, split into pinned and evictable bytes. */
  readonly usage: () => Effect.Effect<{ files: number; bytes: number; pinned: number; pinnedBytes: number }>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Truncate") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service

    const writeRecord = Effect.fn("Truncate.writeRecord")(function* (record: Original) {
      const file = recordPath(record.path)
      const tmp = `${file}.tmp`
      // Write-then-rename: a torn record must never be read as "unpinned" and
      // let cleanup delete evidence that a result still points at.
      yield* fs.writeFileString(tmp, JSON.stringify(record)).pipe(Effect.mapError(causeError))
      yield* fs.rename(tmp, file).pipe(Effect.mapError(causeError))
    })

    const original = Effect.fn("Truncate.original")(function* (file: string) {
      const raw = yield* fs.readFileString(recordPath(file)).pipe(Effect.option)
      if (Option.isNone(raw)) return undefined
      return yield* Effect.try({
        try: () => JSON.parse(raw.value) as Original,
        catch: () => new Error("invalid original record"),
      }).pipe(Effect.catch(() => Effect.succeed(undefined)))
    })

    const seal = Effect.fn("Truncate.seal")(function* (file: string, meta: OriginalMeta = {}) {
      const sealed = yield* Effect.gen(function* () {
        const info = yield* fs.stat(file)
        const sha256 = yield* hashFile(file)
        const previous = yield* original(file)
        const record: Original = {
          ...meta,
          path: file,
          bytes: Number(info.size),
          sha256,
          created: previous?.created ?? Date.now(),
          pinned: previous?.pinned ?? false,
          ...(previous?.ref ? { ref: previous.ref } : {}),
        }
        yield* writeRecord(record)
        return record
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            log.warn("original record not written", { file, error: error.message })
            return undefined
          }),
        ),
      )
      return sealed
    })

    const pin = Effect.fn("Truncate.pin")(function* (file: string, ref?: string) {
      const record = (yield* original(file)) ?? (yield* seal(file))
      if (!record) return
      yield* writeRecord({ ...record, pinned: true, ...(ref ? { ref } : {}) }).pipe(Effect.catch(() => Effect.void))
    })

    const unpin = Effect.fn("Truncate.unpin")(function* (file: string) {
      const record = yield* original(file)
      if (!record?.pinned) return
      const { ref: _ref, ...rest } = record
      yield* writeRecord({ ...rest, pinned: false }).pipe(Effect.catch(() => Effect.void))
    })

    const releaseSession = Effect.fn("Truncate.releaseSession")(function* (sessionID: string) {
      const entries = yield* fs.readDirectory(TRUNCATION_DIR).pipe(
        Effect.catch(() => Effect.succeed([] as string[])),
      )
      let released = 0
      for (const entry of entries) {
        if (!entry.startsWith("tool_") || entry.endsWith(RECORD_SUFFIX)) continue
        const file = path.join(TRUNCATION_DIR, entry)
        const record = yield* original(file)
        if (!record?.pinned) continue
        // `ref` is `session:<id> message:<id>`; the recorded owner is the same
        // session either way. Match both so an owner recorded without a ref (an
        // older or ref-less pin) is still released.
        if (record.sessionID !== sessionID && !record.ref?.includes(`session:${sessionID}`)) continue
        yield* unpin(file)
        released += 1
      }
      if (released > 0) log.info("released pinned originals", { sessionID, released })
      return released
    })

    const verify = Effect.fn("Truncate.verify")(function* (file: string) {
      const record = yield* original(file)
      if (!record) return false
      const actual = yield* hashFile(file).pipe(Effect.catch(() => Effect.succeed("")))
      return actual === record.sha256
    })

    const read = Effect.fn("Truncate.read")(function* (file: string, range: Range = {}) {
      const record = yield* original(file)
      const bytes = yield* fs.readFile(file).pipe(Effect.option)
      if (Option.isNone(bytes)) return undefined
      const buffer = Buffer.from(bytes.value)
      const offset = Math.max(0, Math.min(range.offset ?? 0, buffer.length))
      const limit = range.limit ?? buffer.length - offset
      const text = buffer.subarray(offset, offset + Math.max(0, limit)).toString("utf-8")
      if (!record) return { path: file, bytes: buffer.length, sha256: "", created: 0, pinned: false, text }
      return { ...record, text }
    })

    const usage = Effect.fn("Truncate.usage")(function* () {
      const entries = yield* fs
        .readDirectory(TRUNCATION_DIR)
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      let files = 0
      let bytes = 0
      let pinned = 0
      let pinnedBytes = 0
      for (const entry of entries) {
        if (!entry.startsWith("tool_") || entry.endsWith(RECORD_SUFFIX)) continue
        const file = path.join(TRUNCATION_DIR, entry)
        const info = yield* fs.stat(file).pipe(Effect.option)
        const size = Option.isSome(info) ? Number(info.value.size) : 0
        files += 1
        bytes += size
        const record = yield* original(file)
        if (!record?.pinned) continue
        pinned += 1
        pinnedBytes += size
      }
      return { files, bytes, pinned, pinnedBytes }
    })

    const cleanup = Effect.fn("Truncate.cleanup")(function* () {
      const cutoff = Identifier.timestamp(
        Identifier.create("tool", "ascending", Date.now() - Duration.toMillis(RETENTION)),
      )
      const pinnedCutoff = Identifier.timestamp(
        Identifier.create("tool", "ascending", Date.now() - Duration.toMillis(PINNED_RETENTION)),
      )
      const entries = yield* fs.readDirectory(TRUNCATION_DIR).pipe(
        Effect.map((all) => all.filter((name) => name.startsWith("tool_"))),
        Effect.catch(() => Effect.succeed([] as string[])),
      )
      const present = new Set(entries)
      for (const entry of entries) {
        const file = path.join(TRUNCATION_DIR, entry)
        // A sidecar whose original is gone is debris; age it out on its own.
        if (entry.endsWith(RECORD_SUFFIX)) {
          const owner = entry.slice(0, -RECORD_SUFFIX.length)
          if (present.has(owner) || stamp(entry) >= cutoff) continue
          yield* fs.remove(file).pipe(Effect.catch(() => Effect.void))
          continue
        }
        if (stamp(entry) >= cutoff) continue
        const record = yield* original(file)
        // Reference-aware retention: a pinned original is cited evidence, not a
        // temporary spool file, so it survives the ordinary window. Past the
        // pinned window it is released like anything else (see PINNED_RETENTION).
        if (record?.pinned && stamp(entry) >= pinnedCutoff) continue
        yield* fs.remove(file).pipe(Effect.catch(() => Effect.void))
        yield* fs.remove(recordPath(file)).pipe(Effect.catch(() => Effect.void))
      }
      const used = yield* usage()
      if (used.pinned > 0) log.info("truncation spool", used)
      // Warning only — see PINNED_WARN_BYTES. Nothing here evicts pinned evidence.
      if (used.pinnedBytes > PINNED_WARN_BYTES) log.warn("truncation spool above pinned warning threshold", used)
    })

    const write = Effect.fn("Truncate.write")(function* (content: string | Uint8Array, meta: OriginalMeta = {}) {
      const file = path.join(TRUNCATION_DIR, ToolID.ascending())
      const bytes = typeof content === "string" ? Buffer.from(content, "utf-8") : Buffer.from(content)
      const fail = (cause: unknown) => new Error(`truncation spool write failed: ${String(cause)}`)
      yield* fs.ensureDir(TRUNCATION_DIR).pipe(Effect.mapError(fail))
      yield* (typeof content === "string" ? fs.writeFileString(file, content) : fs.writeFile(file, content)).pipe(
        Effect.mapError(fail),
      )
      yield* writeRecord({
        ...meta,
        path: file,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        created: Date.now(),
        pinned: false,
      }).pipe(Effect.mapError(fail))
      return file
    })

    const output = Effect.fn("Truncate.output")(function* (text: string, options: Options = {}, agent?: Agent.Info) {
      const preview = previewToolOutput(text, options)
      if (!preview.truncated) {
        return { content: preview.content, truncated: false } as const
      }
      const outcome = options.outcome ?? "success"
      const owner = { sessionID: options.sessionID, messageID: options.messageID }
      const written = yield* write(text, { ...owner, tool: options.tool, agent: agent?.name }).pipe(Effect.option)
      if (Option.isNone(written)) {
        // Durable storage is unavailable: the preview is the only copy left, so
        // keep the one we already built rather than failing the tool call.
        log.warn("truncation spool unavailable; returning preview only")
        return { content: `${preview.content}\n\n${NOT_RETAINED}`, truncated: true } as const
      }
      const file = written.value
      // Successful output is evidence a later turn may cite; a failure preview
      // keeps the ordinary spool lifetime (its diagnostic tail is already inline).
      // The ref names the owner so a session delete or export can release it.
      if (outcome !== "error") {
        const ref = options.sessionID
          ? `session:${options.sessionID}${options.messageID ? ` message:${options.messageID}` : ""}`
          : undefined
        yield* pin(file, ref).pipe(Effect.catch(() => Effect.void))
      }
      const hint = formatToolTruncationHint(file, outcome)
      return {
        content: `${preview.content}\n\n${hint}`,
        truncated: true,
        outputPath: file,
      } as const
    })

    yield* cleanup().pipe(
      Effect.catchCause((cause) => {
        log.error("truncation cleanup failed", { cause: Cause.pretty(cause) })
        return Effect.void
      }),
      Effect.repeat(Schedule.spaced(Duration.hours(1))),
      Effect.delay(Duration.minutes(1)),
      Effect.forkScoped,
    )

    return Service.of({ cleanup, write, output, seal, original, pin, unpin, releaseSession, verify, read, usage })
  }),
)

/**
 * Model-facing recovery hint. Points at the retained original first — a bounded
 * `read` or a `history` lookup — because that costs one call, while spawning an
 * actor to re-derive the same evidence costs a whole context.
 *
 * `grep` is named too on purpose: `read` pages by line, so a single giant line
 * (minified JSON, base64, a one-line stack trace — exactly what spills) has no
 * second line to page to, and a pattern search is the only way in.
 */
export function formatToolTruncationHint(file: string, outcome: "success" | "error"): string {
  const result = outcome === "error" ? "failed" : "succeeded"
  return `The tool call ${result} but the output was truncated. Full output saved to: ${file}\nRead that file directly with \`read\` and offset/limit for the exact range, \`grep\` it for a pattern when the content is one long line, or find it with \`history\`. Do not re-run the command to recover it.`
}

export const defaultLayer = layer.pipe(Layer.provide(AppFileSystem.defaultLayer), Layer.provide(NodePath.layer))