import fs from "fs/promises"
import path from "path"
import { Data, Effect, Option } from "effect"
import { Bus } from "@/bus"
import { File } from "@/file"
import { SessionID, MessageID } from "./schema"
import { ProjectID } from "@/project/schema"
import {
  metaDir,
  checkpointPath,
  memoryPath,
} from "./checkpoint-paths"
import {
  validateSnapshot,
  validateLearning,
  validateMemory,
  validateProgress,
  validateBudget,
  validateBudgetSections,
  extractTitlesFromLearning,
  type Violation,
} from "./checkpoint-validator"
import { CHECKPOINT_SECTION_BUDGETS, MEMORY_SECTION_BUDGETS } from "./checkpoint-templates"
import * as CheckpointContext from "./checkpoint-context"
import * as Telemetry from "./telemetry"

/**
 * Returns the set of every Discovered-section title currently present in
 * the single `checkpoint.md` file. In v5, checkpoints are not numbered —
 * the writer overwrites `checkpoint.md` each pass (carrying forward prior
 * entries), so all titles in the file represent "prior" knowledge the
 * validator can use for de-duplication.
 */
export async function loadPriorDiscoveredTitles(
  sessionID: SessionID,
): Promise<Set<string>> {
  const text = await Bun.file(checkpointPath(sessionID)).text().catch(() => "")
  if (!text) return new Set()
  return new Set(extractTitlesFromLearning(text))
}

/**
 * Read the single-file checkpoint artifacts and run their validators.
 * Caller passes pre-computed `priorTitles` and `expectedRevisions` so they
 * are not re-read on each retry attempt.
 *
 * Used by `tryStartCheckpointWriter`'s validate-retry loop, and by the
 * splitover plugin's preStop hook in LEGACY mode — where the writer edited
 * checkpoint.md in place, so the disk copy IS the candidate.
 */
export async function runValidatorsForCkpt(
  sessionID: SessionID,
  injected: {
    priorTitles: Set<string>
    expectedRevisions: { id: string; expectedText: string }[]
    projectID: ProjectID
    budgets?: { checkpoint: number; memory: number; progress_per_task: number }
  },
): Promise<Violation[]> {
  const checkpointContent = await Bun.file(checkpointPath(sessionID)).text().catch(() => "")
  return runValidatorsForCkptContent(checkpointContent, { ...injected, sessionID })
}

/**
 * The same validators, against content held in memory instead of read from
 * `checkpoint.md`.
 *
 * This is the single source of validation outcomes, and it is what makes the
 * patch writer work at all: under patch mode `checkpoint.md` on disk is
 * UNCHANGED until publication, so a disk-reading validator would report
 * `topic-missing` on every preStop and loop the writer up to MAX_PRE_REACT
 * against a file it was never supposed to have written yet. preStop therefore
 * validates the assembled document here, and only a clean result is published.
 *
 * MEMORY.md stays a disk read: project memory is still edited in place (the
 * atomic guarantee covers checkpoint.md only — see plan §1b limitations), so the
 * on-disk copy is the candidate for those rules.
 */
export async function runValidatorsForCkptContent(
  checkpointContent: string,
  injected: {
    priorTitles: Set<string>
    expectedRevisions: { id: string; expectedText: string }[]
    projectID: ProjectID
    budgets?: { checkpoint: number; memory: number; progress_per_task: number }
    /** Session the content belongs to. Telemetry correlation only. */
    sessionID?: SessionID
  },
): Promise<Violation[]> {
  const memoryContent = await Bun.file(memoryPath(injected.projectID)).text().catch(() => "")

  const violations: Violation[] = []

  if (checkpointContent) {
    violations.push(...validateSnapshot(checkpointContent, "checkpoint.md"))
    violations.push(...validateLearning(checkpointContent, "checkpoint.md", injected.priorTitles))
  } else {
    violations.push({
      file: "checkpoint.md",
      rule: "topic-missing",
      severity: "error",
      detail: `checkpoint file did not exist after writer finished`,
    })
  }

  if (memoryContent && injected.expectedRevisions.length > 0) {
    violations.push(...validateMemory(memoryContent, injected.expectedRevisions))
  }

  // Budget validation (v5)
  const budgets = injected.budgets ?? { checkpoint: 11_000, memory: 10_000, progress_per_task: 6_000 }

  if (checkpointContent) {
    violations.push(...validateBudget(checkpointContent, budgets.checkpoint, "checkpoint.md"))
  }

  if (memoryContent) {
    violations.push(...validateBudget(memoryContent, budgets.memory, "MEMORY.md"))
  }

  // Per-section budget validation (v5)
  if (checkpointContent) {
    violations.push(...validateBudgetSections(checkpointContent, CHECKPOINT_SECTION_BUDGETS, "checkpoint.md"))
  }
  if (memoryContent) {
    violations.push(...validateBudgetSections(memoryContent, MEMORY_SECTION_BUDGETS, "MEMORY.md"))
  }

  // Plan §0: validation outcome, recorded where it is produced. The writer's
  // actor status is a DIFFERENT fact — actor/spawn.ts delivers status:success
  // even when the preStop hook gave up after MAX_PRE_REACT, so a green actor
  // outcome does not imply a valid file. Counts only: no file text, no paths.
  Telemetry.record("checkpoint.validate", {
    session_id: injected.sessionID,
    checkpoint_present: checkpointContent.length > 0,
    memory_present: memoryContent.length > 0,
    violations: violations.length,
    errors: violations.filter((v) => v.severity === "error").length,
    extract_required: violations.filter((v) => v.severity === "extract-required").length,
    warnings: violations.filter((v) => v.severity === "warn").length,
  })

  return violations
}

/**
 * Validate every present `tasks/<id>/progress.md` once. Hoisted out of the
 * retry loop because progress.md doesn't change between retry attempts
 * (the writer is busy fixing checkpoint/memory at that point) and
 * `next-filler` warnings on stale unrelated tasks are noise the writer
 * can't fix on retry anyway.
 *
 * TODO: filter by mtime > interval-start so we don't surface stale warnings
 * for tasks not touched in this interval at all.
 */
export async function runTaskProgressValidators(sessionID: SessionID): Promise<Violation[]> {
  const violations: Violation[] = []
  const taskMemRoot = path.join(metaDir(sessionID), "tasks")
  const taskDirs = await fs.readdir(taskMemRoot).catch(() => [] as string[])
  for (const tid of taskDirs) {
    const progPath = path.join(taskMemRoot, tid, "progress.md")
    const prog = await fs.readFile(progPath, "utf-8").catch(() => "")
    if (prog) {
      violations.push(...validateProgress(prog, `tasks/${tid}/progress.md`))
    }
  }
  return violations
}

/**
 * Why a publication did not happen. Typed so callers can distinguish a
 * caller error (empty content) from an I/O failure without string matching.
 */
export class CheckpointPublishError extends Data.TaggedError("CheckpointPublishError")<{
  readonly reason: "empty" | "io"
  readonly detail: string
  readonly cause?: unknown
}> {}

/**
 * Publish validated checkpoint content atomically (plan §1b).
 *
 * Write `checkpoint.md.tmp` → `fh.sync()` → `rename` onto `checkpoint.md`, then
 * record the publication. The rename is the commit point: readers open by path,
 * so they see either the whole old file or the whole new one, never a torn
 * write, and an open fd keeps the old inode alive until it is closed.
 *
 * The publish record is written only AFTER the rename succeeds, and the settle
 * watcher advances `last_checkpoint_message_id` only when it finds one. That
 * ordering is what makes the two facts transactional:
 *   - death before rename  → prior complete file + old watermark (consistent);
 *   - death after rename   → newer file + old watermark = re-cover, never a gap;
 *   - both done            → file and watermark move together.
 *
 * SCOPE: the atomic guarantee covers `checkpoint.md` only. `MEMORY.md` and
 * `notes.md` are still written in place by the writer, and main-agent file
 * tools can still edit `checkpoint.md` behind the writer's back (the patch
 * tool's base-hash CAS catches that and re-snapshots once).
 *
 * `node:fs/promises` rather than `Bun.file` on purpose: this is core code that
 * also ships through `script/build-node.ts` (AGENTS.md, "Bun and Node
 * runtimes"). The `Bun.file` reads at checkpoint-retry.ts:32 are legacy.
 */
export function publishCheckpoint(input: {
  sessionID: SessionID
  actorID: string
  content: string
  endMessageID?: MessageID
}): Effect.Effect<void, CheckpointPublishError> {
  return Effect.gen(function* () {
    if (input.content.trim().length === 0) {
      return yield* new CheckpointPublishError({
        reason: "empty",
        detail: "refusing to publish empty checkpoint content",
      })
    }

    const dir = metaDir(input.sessionID)
    const target = checkpointPath(input.sessionID)
    const tmp = `${target}.tmp`

    yield* Effect.tryPromise({
      try: async () => {
        await fs.mkdir(dir, { recursive: true })
        const fh = await fs.open(tmp, "w")
        try {
          await fh.writeFile(input.content, "utf-8")
          // Durability before visibility: without the sync the rename could be
          // ordered ahead of the data on a crash, leaving a complete-LOOKING
          // name pointing at a truncated inode.
          await fh.sync()
        } finally {
          await fh.close()
        }
        await fs.rename(tmp, target)
        // The rename is durable only once the DIRECTORY entry is synced. Without
        // this the watermark's SQLite commit can outlive a lost rename on power
        // loss, leaving a complete OLD checkpoint.md under an ADVANCED watermark
        // — the one ordering "file and watermark move together" does not cover.
        // Best-effort: some filesystems reject fsync on a directory handle.
        const dh = await fs.open(dir, "r").catch(() => undefined)
        if (dh) {
          try {
            await dh.sync()
          } catch {
            // EINVAL/ENOTSUP on directory fsync — the rename still happened.
          } finally {
            await dh.close()
          }
        }
      },
      catch: (cause) =>
        new CheckpointPublishError({
          reason: "io",
          detail: `failed to publish checkpoint.md: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    })

    // After the rename: subscribers (e.g. the semantic memory indexer) observe
    // the published file at its final path. Service-optional so callers with no
    // Bus context still publish the file.
    const bus = yield* Effect.serviceOption(Bus.Service)
    if (Option.isSome(bus)) {
      yield* bus.value.publish(File.Event.Edited, { file: target }).pipe(Effect.ignore)
    }

    CheckpointContext.recordPublish(input.sessionID, input.actorID, { endMessageID: input.endMessageID })

    Telemetry.record("checkpoint.publish", {
      session_id: input.sessionID,
      writer_actor_id: input.actorID,
      end_message_id: input.endMessageID,
      bytes: Buffer.byteLength(input.content),
    })
  })
}

/**
 * Rename `checkpoint.md` to `checkpoint.invalid.md` to mark it as
 * failed-validation. File persists on disk for post-mortem inspection.
 */
export async function quarantineCheckpoint(
  sessionID: SessionID,
): Promise<void> {
  const dir = metaDir(sessionID)
  const from = path.join(dir, `checkpoint.md`)
  const to = path.join(dir, `checkpoint.invalid.md`)
  await fs.rename(from, to).catch(() => {}) // tolerate writer never produced one
}

/**
 * Build the system-reminder body that the writer subagent receives on a
 * validation-failure retry. Errors are grouped by file; each error's
 * `detail` becomes a bullet under the file's heading. Followed by the
 * absolute paths the writer must Edit/Read.
 *
 * Used by the validate-retry loop in `tryStartCheckpointWriter` (Task 13).
 */
export function buildReflectionMessage(
  errors: Violation[],
  paths: { checkpoint: string; memory: string },
  opts?: { patchMode?: boolean },
): string {
  const grouped = new Map<string, string[]>()
  for (const e of errors) {
    const list = grouped.get(e.file) ?? []
    list.push(`- ${e.detail}`)
    grouped.set(e.file, list)
  }
  const sections = [...grouped.entries()].map(
    ([file, lines]) => `${file}:\n${lines.join("\n")}`,
  )
  return [
    "<system-reminder>",
    opts?.patchMode
      ? "The previous attempt at this checkpoint had validation errors. Fix ONLY the issues listed below. For checkpoint.md, send corrected `checkpoint_patch` batches (do not edit checkpoint.md directly); MEMORY.md and notes.md can be edited directly. Other content may stay the same."
      : "The previous attempt at this checkpoint had validation errors. Read your output at the absolute paths below, fix ONLY the issues listed, and write again. Other content may stay the same.",
    "",
    sections.join("\n\n"),
    "",
    `CHECKPOINT_PATH = ${paths.checkpoint}`,
    `MEMORY_PATH     = ${paths.memory}`,
    "</system-reminder>",
  ].join("\n")
}

/**
 * Build a reflection prompt for extract-required budget violations. Instructs
 * the writer to split over-budget files into spillover files rather than
 * fixing structural errors.
 */
export function buildExtractionReflection(violations: Violation[], opts?: { patchMode?: boolean }): string {
  const overBudget = violations.filter((v) => v.severity === "extract-required")
  const files = overBudget.map((v) => `${v.file} (${v.detail})`).join(", ")
  const apply = opts?.patchMode
    ? `After extraction:
  - For MEMORY.md: edit it directly — REMOVE the extracted lines and INSERT an index line near the bottom:
    "- See <spillover-filename>.md (N entries) — short summary"
  - For checkpoint.md: do NOT edit checkpoint.md directly — this fire publishes through \`checkpoint_patch\`. Send a \`checkpoint_patch\` batch for each changed section with the trimmed body (extracted lines removed, spillover index line inserted), echoing the BASE_HASH from your prompt. The spillover file itself is written directly.`
    : `After extraction, edit the main file to:
  - REMOVE the extracted lines
  - INSERT an index line near the bottom:
    "- See <spillover-filename>.md (N entries) — short summary"`
  return `EXTRACTION REQUIRED: The following files exceed their token budget: ${files}.

Extract the LESS-IMPORTANT topic cluster from the over-budget file into a new spillover file:
  - Checkpoint spillover: checkpoint-<topic>.md (sibling of checkpoint.md)
  - Memory spillover: MEMORY-<topic>.md (sibling of MEMORY.md)

Selection criteria for "less important" (extract THESE first):
  - Already-stable decisions unlikely to be revisited
  - Dead ends before Discovered entries
  - Historical / completed steps before recent / in-progress
  - Topics not directly relevant to the current focus task

${apply}

When trimming a section, keep its required markers: the \`Topic: ...\` line in §1, \`### Discovered\` / \`### Dead ends\` in §7, and \`### Execution context\` / \`### Live resources\` / \`### Session metadata\` in §9.

Re-validation will run after this single extraction.`
}
