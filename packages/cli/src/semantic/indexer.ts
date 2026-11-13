/**
 * Keeps the optional semantic index level with the lexical writers.
 *
 * The lexical row is written first: the history writer's queue for `traj`, the
 * write/edit tools for `memory`. This service only observes those completed
 * writes, coalesces the affected sources, and asks the operator-provided updater
 * to re-embed exactly those sources. It never runs on the search path, never
 * blocks a turn, and never infers deletions from absence.
 */
import { Effect, Option, Queue } from "effect"
import { spawn } from "node:child_process"
import path from "path"
import { Bus } from "@/bus"
import { File } from "@/file"
import { basePartId } from "@/history/chunk"
import { MessageV2 } from "@/session/message-v2"
import { Global } from "@/global"
import { Log } from "@/util"

const log = Log.create({ service: "semantic.indexer" })
let started = false

/** Quiet period after the last observed write before a flush is spawned. */
const DEBOUNCE = "3 seconds"
/** Above this many targets a targeted run costs more than one full reconcile. */
export const MAX_TARGETS = 400
const TIMEOUT_MS = 180_000

export type Corpus = "memory" | "traj"
export type Plan = { corpus: Corpus; sources: Set<string>; drops: Set<string> }
type Job = { corpus: Corpus; source: string; drop: boolean }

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

/** The memory corpus source for a written file, or undefined when it is not one. */
export function memorySource(file: string): string | undefined {
  const root = path.resolve(memoryRoot())
  const resolved = path.resolve(file)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return undefined
  return resolved.endsWith(".md") ? resolved : undefined
}

/** Run the updater and wait for it, so one corpus never has two writers. */
async function run(argv: string[]): Promise<void> {
  const updater = process.env.MIMOCODE_SEMINDEX_UPDATER
  if (!updater || argv.length === 0) return
  await new Promise<void>((resolve) => {
    const child = spawn(process.env.PYTHON ?? "python3", [updater, ...argv], { stdio: "ignore" })
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS)
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    child.on("error", (error) => {
      log.debug("semantic updater failed to start", { error: String(error) })
      done()
    })
    child.on("exit", done)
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

const drain = (queue: Queue.Queue<Job>, first: Job) =>
  Effect.gen(function* () {
    const jobs = [first]
    // Trailing debounce: keep waiting while writes keep arriving, so a burst of
    // parts becomes one flush instead of one flush per part.
    while (true) {
      const before = jobs.length
      yield* Effect.sleep(DEBOUNCE)
      while (true) {
        const next = yield* Queue.poll(queue)
        if (Option.isNone(next)) break
        jobs.push(next.value)
      }
      if (jobs.length === before) break
    }
    for (const item of plan(jobs)) yield* Effect.promise(() => run(args(item)))
  })

/**
 * Long-running watcher, forked detached from the instance bootstrap. It starts
 * once per process: the corpora it maintains are global, not per project.
 */
export const start: Effect.Effect<void, never, Bus.Service> = Effect.gen(function* () {
  if (started || !enabled()) return
  started = true
  const bus = yield* Bus.Service
  const queue = yield* Queue.unbounded<Job>()
  yield* bus.subscribeCallback(File.Event.Edited, (evt) => {
    const source = memorySource(evt.properties.file)
    if (source) Queue.offerUnsafe(queue, { corpus: "memory", source, drop: false })
  })
  yield* bus.subscribeCallback(MessageV2.Event.PartUpdated, (evt) => {
    Queue.offerUnsafe(queue, { corpus: "traj", source: basePartId(evt.properties.part.id), drop: false })
  })
  yield* bus.subscribeCallback(MessageV2.Event.PartRemoved, (evt) => {
    Queue.offerUnsafe(queue, { corpus: "traj", source: basePartId(evt.properties.partID), drop: true })
  })
  // Catch up on anything written while this process was not running. The full
  // reconcile also prunes sources no targeted run can prove gone.
  yield* Effect.promise(() => run(["update", "memory"]))
  yield* Effect.promise(() => run(["update", "traj"]))
  yield* Effect.forever(
    Effect.gen(function* () {
      yield* drain(queue, yield* Queue.take(queue))
    }),
  )
})

export * as SemanticIndexer from "./indexer"