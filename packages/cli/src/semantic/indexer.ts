/**
 * Keeps the optional semantic index level with the lexical writers.
 *
 * The lexical row is written first: the history writer publishes
 * `History.Event.Indexed` after its row lands, and the write/edit tools publish
 * `File.Event.Edited` for memory files. This watcher only observes those
 * completed writes, coalesces the affected sources, and asks the
 * operator-provided updater to re-embed exactly those sources. It never runs on
 * the search path, never blocks a turn, and never infers deletions from absence.
 */
import { Effect, Option, Queue } from "effect"
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "path"
import { Bus } from "@/bus"
import { File } from "@/file"
import { Event as HistoryEvent } from "@/history/events"
import { Global } from "@/global"
import { Log } from "@/util"

const log = Log.create({ service: "semantic.indexer" })

/** Quiet period after the last observed write before a flush is spawned. */
const DEBOUNCE = "3 seconds"
/** Backoff before a failed batch or catch-up is tried again. */
const RETRY = "60 seconds"
/** Upper bound on the debounce, so continuous writes still flush. */
const MAX_WAIT_MS = 30_000
/** A batch is split into chunks of at most this many targets, one run each. */
export const MAX_TARGETS = 400
/** Consecutive failed attempts before one chunk or the catch-up is given up. */
const MAX_ATTEMPTS = 5
const TIMEOUT_MS = 180_000

export type Corpus = "memory" | "traj"
export type Plan = { corpus: Corpus; sources: Set<string>; drops: Set<string> }
export type Job = { corpus: Corpus; source: string; drop: boolean; seq: number; attempts?: number }

// One pending set and one worker per corpus: the corpora are global, while Bus
// subscriptions are per project instance, so every instance feeds the same
// state. A failure in one corpus must not stall the other, and coalescing at
// enqueue keeps a sustained failure from growing without bound.
type State = {
  pending: Map<string, Job>
  wake: Queue.Queue<void>
  worker: boolean
  catchUp: boolean
  catchUpAttempts: number
}
const states = new Map<Corpus, State>()
let sequence = 0

export function enabled(): boolean {
  return (
    process.env.MIMOCODE_SEMANTIC_ENABLED === "true" &&
    process.env.MIMOCODE_SEMANTIC_INDEX === "true" &&
    !!process.env.MIMOCODE_SEMINDEX_UPDATER
  )
}

/** One targeted run for a plan, never widened to a full reconcile. */
export function args(plan: Plan): string[] {
  if (plan.sources.size + plan.drops.size === 0) return []
  const argv = ["update", plan.corpus]
  for (const source of plan.sources) argv.push("--source", source)
  for (const source of plan.drops) argv.push("--drop", source)
  return argv
}

/** Bounded work unit: one chunk is one updater run, retried or abandoned alone. */
export function chunks<T>(items: T[], size = MAX_TARGETS): T[][] {
  const out: T[][] = []
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size))
  return out
}

export function memoryRoot(): string {
  return path.join(Global.Path.data, "memory")
}

function real(value: string): string | undefined {
  try {
    return fs.realpathSync(value)
  } catch {
    return undefined
  }
}

/**
 * Whether a written markdown file belongs to the corpus rooted at `root`.
 * Comparison uses real paths, so a symlink inside the tree cannot widen the
 * corpus to content outside it. An unresolvable path is rejected rather than
 * trusted: the write event fired for a file that no longer exists.
 */
export function contained(root: string, file: string): boolean {
  const resolved = path.resolve(file)
  if (!resolved.endsWith(".md")) return false
  const base = real(path.resolve(root))
  const target = real(resolved)
  if (!base || !target) return false
  return target === base || target.startsWith(base + path.sep)
}

/** The memory corpus source for a written file, or undefined when it is not one. */
export function memorySource(file: string): string | undefined {
  const resolved = path.resolve(file)
  return contained(memoryRoot(), resolved) ? resolved : undefined
}

/** Bounded stderr tail kept for the failure log (bytes). */
export const STDERR_TAIL_BYTES = 2048

export function appendStderrTail(tail: Buffer, chunk: Buffer, limit = STDERR_TAIL_BYTES): Buffer {
  const next = tail.length === 0 ? chunk : Buffer.concat([tail, chunk])
  return next.length > limit ? next.subarray(next.length - limit) : next
}

/** Run the updater and wait for it, so one corpus never has two writers. */
export async function run(argv: string[]): Promise<boolean> {
  const updater = process.env.MIMOCODE_SEMINDEX_UPDATER
  if (!updater || argv.length === 0) return true
  return await new Promise<boolean>((resolve) => {
    const child = spawn(process.env.PYTHON ?? "python3", [updater, ...argv], { stdio: ["ignore", "ignore", "pipe"] })
    let stderr: Buffer = Buffer.alloc(0)
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendStderrTail(stderr, chunk)
    })
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS)
    let failed = false
    const done = (ok: boolean) => {
      clearTimeout(timer)
      resolve(ok)
    }
    child.on("error", (error) => {
      failed = true
      log.debug("semantic updater failed to start", { error: String(error) })
      done(false)
    })
    child.on("close", (code, signal) => {
      if (failed) return
      if (code !== 0) {
        log.warn("semantic updater failed", {
          code,
          signal,
          stderr: stderr.toString("utf8").trim(),
        })
      }
      done(code === 0)
    })
  })
}

/**
 * Collapse a batch to one decision per source, newest wins. Sequence numbers
 * matter because a failed batch is re-offered after a backoff, so a stale job
 * can sit behind a newer one for the same source.
 */
export function plan(jobs: Job[]): Plan[] {
  const plans = new Map<Corpus, Map<string, { seq: number; drop: boolean }>>()
  for (const job of jobs) {
    const entries = plans.get(job.corpus) ?? new Map<string, { seq: number; drop: boolean }>()
    const current = entries.get(job.source)
    if (!current || job.seq > current.seq) entries.set(job.source, { seq: job.seq, drop: job.drop })
    plans.set(job.corpus, entries)
  }
  return [...plans].map(([corpus, entries]) => ({
    corpus,
    sources: new Set([...entries].filter(([, value]) => !value.drop).map(([source]) => source)),
    drops: new Set([...entries].filter(([, value]) => value.drop).map(([source]) => source)),
  }))
}

const enqueue = (state: State, job: Job) => {
  const current = state.pending.get(job.source)
  if (!current || job.seq >= current.seq) state.pending.set(job.source, job)
  Queue.offerUnsafe(state.wake, undefined)
}

const flush = (corpus: Corpus, state: State) =>
  Effect.gen(function* () {
    const batch = [...state.pending.values()]
    state.pending.clear()
    let retry = false
    if (state.catchUp) {
      if (yield* Effect.promise(() => run(["update", corpus]))) {
        state.catchUp = false
        state.catchUpAttempts = 0
      } else {
        // A full reconcile can be permanently impossible (row, byte or chunk
        // bound). Give up on it rather than starving targeted maintenance.
        state.catchUpAttempts += 1
        retry = true
        if (state.catchUpAttempts >= MAX_ATTEMPTS) {
          state.catchUp = false
          log.warn("semantic catch-up abandoned", { corpus })
        }
      }
    }
    for (const chunk of chunks(batch)) {
      const argv = args(plan(chunk)[0] ?? { corpus, sources: new Set(), drops: new Set() })
      if (argv.length === 0) continue
      if (yield* Effect.promise(() => run(argv))) continue
      // Only this chunk's decisions are retried; the next chunk still runs.
      retry = true
      for (const job of chunk) {
        const attempts = (job.attempts ?? 0) + 1
        if (attempts >= MAX_ATTEMPTS) {
          log.warn("semantic decision abandoned", { corpus, source: job.source })
          continue
        }
        const current = state.pending.get(job.source)
        if (!current || current.seq <= job.seq) state.pending.set(job.source, { ...job, attempts })
      }
    }
    if (!retry) return
    log.warn("semantic update failed; retrying", { corpus })
    yield* Effect.sleep(RETRY)
    Queue.offerUnsafe(state.wake, undefined)
  })

const worker = (corpus: Corpus, state: State) =>
  Effect.forever(
    Effect.gen(function* () {
      yield* Queue.take(state.wake)
      // Trailing debounce: keep waiting while writes keep arriving, so a burst
      // of parts becomes one flush instead of one flush per part. A sustained
      // stream must not postpone maintenance forever, so the wait is capped.
      const deadline = Date.now() + MAX_WAIT_MS
      while (true) {
        yield* Effect.sleep(DEBOUNCE)
        let more = false
        while (true) {
          const next = yield* Queue.poll(state.wake)
          if (Option.isNone(next)) break
          more = true
        }
        if (!more) break
        if (Date.now() >= deadline || state.pending.size >= MAX_TARGETS) break
      }
      yield* flush(corpus, state)
    }),
  )

/**
 * Subscribe this instance's bus and start the shared workers on first use.
 * Forked detached from the instance bootstrap; inert without the gates.
 */
export const start: Effect.Effect<void, never, Bus.Service> = Effect.gen(function* () {
  if (!enabled()) return
  const bus = yield* Bus.Service
  for (const corpus of ["memory", "traj"] as const) {
    if (states.has(corpus)) continue
    states.set(corpus, {
      pending: new Map<string, Job>(),
      wake: yield* Queue.dropping<void>(1),
      worker: false,
      catchUp: true,
      catchUpAttempts: 0,
    })
  }
  const memory = states.get("memory")!
  const traj = states.get("traj")!
  yield* bus.subscribeCallback(File.Event.Edited, (evt) => {
    const source = memorySource(evt.properties.file)
    if (source) enqueue(memory, { corpus: "memory", source, drop: false, seq: ++sequence })
  })
  yield* bus.subscribeCallback(HistoryEvent.Indexed, (evt) => {
    enqueue(traj, {
      corpus: "traj",
      source: evt.properties.partID,
      drop: evt.properties.deleted,
      seq: ++sequence,
    })
  })
  for (const corpus of ["memory", "traj"] as const) {
    const state = states.get(corpus)!
    if (state.worker) continue
    state.worker = true
    // Catch up on anything written while this process was not running, and on
    // sources no targeted run can prove gone.
    Queue.offerUnsafe(state.wake, undefined)
    yield* Effect.forkDetach(worker(corpus, state))
  }
})

export * as SemanticIndexer from "./indexer"
