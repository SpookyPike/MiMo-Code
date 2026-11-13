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
/** Above this many targets a targeted run costs more than one full reconcile. */
export const MAX_TARGETS = 400
const TIMEOUT_MS = 180_000

export type Corpus = "memory" | "traj"
export type Plan = { corpus: Corpus; sources: Set<string>; drops: Set<string> }
export type Job = { corpus: Corpus; source: string; drop: boolean; seq: number }

// One queue and one worker per corpus: the corpora are global, while Bus
// subscriptions are per project instance, so every instance feeds the same
// queues. A failure in one corpus must not stall the other.
const states = new Map<Corpus, { queue: Queue.Queue<Job>; worker: boolean }>()
let sequence = 0

export function enabled(): boolean {
  return (
    process.env.MIMOCODE_SEMANTIC_ENABLED === "true" &&
    process.env.MIMOCODE_SEMANTIC_INDEX === "true" &&
    !!process.env.MIMOCODE_SEMINDEX_UPDATER
  )
}

/** Targeted argv, or one full reconcile when the batch grew past the targeted bound. */
export function args(plan: Plan): string[] {
  const targets = plan.sources.size + plan.drops.size
  if (targets === 0) return []
  if (targets > MAX_TARGETS) return ["update", plan.corpus]
  const argv = ["update", plan.corpus]
  for (const source of plan.sources) argv.push("--source", source)
  for (const source of plan.drops) argv.push("--drop", source)
  return argv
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

/** Run the updater and wait for it, so one corpus never has two writers. */
async function run(argv: string[]): Promise<boolean> {
  const updater = process.env.MIMOCODE_SEMINDEX_UPDATER
  if (!updater || argv.length === 0) return true
  return await new Promise<boolean>((resolve) => {
    const child = spawn(process.env.PYTHON ?? "python3", [updater, ...argv], { stdio: "ignore" })
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS)
    const done = (ok: boolean) => {
      clearTimeout(timer)
      resolve(ok)
    }
    child.on("error", (error) => {
      log.debug("semantic updater failed to start", { error: String(error) })
      done(false)
    })
    child.on("exit", (code) => done(code === 0))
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

const drain = (corpus: Corpus, jobs: Queue.Queue<Job>, first: Job) =>
  Effect.gen(function* () {
    const batch = [first]
    // Trailing debounce: keep waiting while writes keep arriving, so a burst of
    // parts becomes one flush instead of one flush per part.
    while (true) {
      const before = batch.length
      yield* Effect.sleep(DEBOUNCE)
      while (true) {
        const next = yield* Queue.poll(jobs)
        if (Option.isNone(next)) break
        batch.push(next.value)
      }
      if (batch.length === before) break
    }
    const [item] = plan(batch)
    if (!item) return
    const ok = yield* Effect.promise(() => run(args(item)))
    if (ok) return
    // The batch is not lost: a transient lock or model failure is retried, and a
    // permanent one keeps the previous generation published while it retries.
    log.warn("semantic update failed; retrying", { corpus })
    yield* Effect.sleep(RETRY)
    for (const job of batch) Queue.offerUnsafe(jobs, job)
  })

const worker = (corpus: Corpus, jobs: Queue.Queue<Job>) =>
  Effect.gen(function* () {
    // Catch up on anything written while this process was not running, and on
    // sources no targeted run can prove gone. Retried rather than dropped.
    while (true) {
      if (yield* Effect.promise(() => run(["update", corpus]))) break
      log.warn("semantic catch-up failed; retrying", { corpus })
      yield* Effect.sleep(RETRY)
    }
    yield* Effect.forever(
      Effect.gen(function* () {
        yield* drain(corpus, jobs, yield* Queue.take(jobs))
      }),
    )
  })

/**
 * Subscribe this instance's bus and start the shared workers on first use.
 * Forked detached from the instance bootstrap; inert without the gates.
 */
export const start: Effect.Effect<void, never, Bus.Service> = Effect.gen(function* () {
  if (!enabled()) return
  const bus = yield* Bus.Service
  for (const corpus of ["memory", "traj"] as const) {
    if (!states.has(corpus)) states.set(corpus, { queue: yield* Queue.unbounded<Job>(), worker: false })
  }
  const memory = states.get("memory")!
  const traj = states.get("traj")!
  yield* bus.subscribeCallback(File.Event.Edited, (evt) => {
    const source = memorySource(evt.properties.file)
    if (source) Queue.offerUnsafe(memory.queue, { corpus: "memory", source, drop: false, seq: ++sequence })
  })
  yield* bus.subscribeCallback(HistoryEvent.Indexed, (evt) => {
    Queue.offerUnsafe(traj.queue, {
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
    yield* Effect.forkDetach(worker(corpus, state.queue))
  }
})

export * as SemanticIndexer from "./indexer"