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
/** Backoff before a batch whose updater run failed is offered again. */
const RETRY = "60 seconds"
/** Above this many targets a targeted run costs more than one full reconcile. */
export const MAX_TARGETS = 400
const TIMEOUT_MS = 180_000

export type Corpus = "memory" | "traj"
export type Plan = { corpus: Corpus; sources: Set<string>; drops: Set<string> }
type Job = { corpus: Corpus; source: string; drop: boolean }

// One queue and one worker per process: the corpora are global, while Bus
// subscriptions are per project instance, so every instance feeds the same queue.
let queue: Queue.Queue<Job> | undefined
let worker = false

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

function real(value: string): string {
  try {
    return fs.realpathSync(value)
  } catch {
    return value
  }
}

/**
 * The memory corpus source for a written file, or undefined when it is not one.
 * The containment check uses the real path so a symlink inside the memory tree
 * cannot widen the corpus to content outside it.
 */
export function memorySource(file: string): string | undefined {
  const resolved = path.resolve(file)
  if (!resolved.endsWith(".md")) return undefined
  const root = real(path.resolve(memoryRoot()))
  const target = real(resolved)
  if (target !== root && !target.startsWith(root + path.sep)) return undefined
  return resolved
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

export function plan(jobs: Job[]): Plan[] {
  const plans = new Map<Corpus, Plan>()
  for (const job of jobs) {
    const current = plans.get(job.corpus) ?? { corpus: job.corpus, sources: new Set<string>(), drops: new Set<string>() }
    if (job.drop) {
      current.sources.delete(job.source)
      current.drops.add(job.source)
    } else {
      current.drops.delete(job.source)
      current.sources.add(job.source)
    }
    plans.set(job.corpus, current)
  }
  return [...plans.values()]
}

const drain = (jobs: Queue.Queue<Job>, first: Job) =>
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
    const failed = new Set<Corpus>()
    for (const item of plan(batch)) {
      const ok = yield* Effect.promise(() => run(args(item)))
      if (!ok) failed.add(item.corpus)
    }
    if (failed.size === 0) return
    // The batch is not lost: a transient lock or model failure is retried, and a
    // permanent one keeps the previous generation published while it retries.
    log.warn("semantic update failed; retrying", { corpora: [...failed].join(",") })
    yield* Effect.sleep(RETRY)
    for (const job of batch) if (failed.has(job.corpus)) Queue.offerUnsafe(jobs, job)
  })

/**
 * Subscribe this instance's bus and start the shared worker on first use.
 * Forked detached from the instance bootstrap; inert without the gates.
 */
export const start: Effect.Effect<void, never, Bus.Service> = Effect.gen(function* () {
  if (!enabled()) return
  const bus = yield* Bus.Service
  if (!queue) queue = yield* Queue.unbounded<Job>()
  const jobs = queue
  yield* bus.subscribeCallback(File.Event.Edited, (evt) => {
    const source = memorySource(evt.properties.file)
    if (source) Queue.offerUnsafe(jobs, { corpus: "memory", source, drop: false })
  })
  yield* bus.subscribeCallback(HistoryEvent.Indexed, (evt) => {
    Queue.offerUnsafe(jobs, { corpus: "traj", source: evt.properties.partID, drop: evt.properties.deleted })
  })
  if (worker) return
  worker = true
  yield* Effect.forkDetach(
    Effect.gen(function* () {
      // Catch up on anything written while this process was not running. The
      // full reconcile also prunes sources no targeted run can prove gone.
      for (const corpus of ["memory", "traj"] as const) {
        const ok = yield* Effect.promise(() => run(["update", corpus]))
        if (!ok) log.warn("semantic catch-up failed", { corpus })
      }
      yield* Effect.forever(
        Effect.gen(function* () {
          yield* drain(jobs, yield* Queue.take(jobs))
        }),
      )
    }),
  )
})

export * as SemanticIndexer from "./indexer"