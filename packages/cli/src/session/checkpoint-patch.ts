import fs from "fs/promises"
import z from "zod"
import { Effect } from "effect"
import * as Tool from "@/tool/tool"
import { RecoverableError } from "@/tool/recoverable"
import { Token } from "@/util"
import { Config } from "@/config"
import { checkpointPath } from "./checkpoint-paths"
import * as CheckpointContext from "./checkpoint-context"
import type { PatchBatch, PatchState } from "./checkpoint-context"
import { assemblePatch, hashContent, indexSections, resolveSection } from "./checkpoint-merge"
import type { SessionID } from "./schema"

/**
 * Bounded section-level checkpoint patches (plan §2).
 *
 * The writer no longer edits `checkpoint.md`. It captures ONE base snapshot
 * (hash + headings) and then emits batches of changed section bodies through
 * the `checkpoint_patch` tool. The harness merges every batch onto that single
 * base and publishes the assembled document once, at preStop, after the
 * content validator passes. Consequences that matter:
 *
 *   - A batch is never visible to a reader on its own — the file appears whole
 *     or not at all (see publishCheckpoint).
 *   - Sections the writer does not name are copied byte-for-byte out of the
 *     base, so an unchanged section cannot drift between fires.
 *   - The writer cannot conflict with itself, because it no longer writes the
 *     file. The only conflict source left is an EXTERNAL edit (a main-agent
 *     file tool), which the base-hash CAS catches: one re-snapshot, then the
 *     legacy path.
 *
 * The budget is explicit rather than a rigid one-shot: `writer_patch_max_batches`
 * batches, `writer_patch_max_corrective_rounds` corrective rounds, and
 * `writer_patch_token_ceiling` estimated patch tokens. Hitting any ceiling
 * falls back to the legacy in-place writer, and every fallback and corrective
 * round is counted into WriterCachePerf so a low fallback rate stays a measured
 * result instead of an assumption.
 */

async function readCheckpoint(sessionID: SessionID): Promise<string> {
  return fs.readFile(checkpointPath(sessionID), "utf-8").catch(() => "")
}

const DESCRIPTION = `Record the checkpoint sections that CHANGED, as one or more bounded patch batches.

Call this instead of editing CHECKPOINT_PATH. The harness owns the file: it merges your batches onto the snapshot it captured when this fire started, validates the assembled document, and publishes it atomically. A section you do not name is carried forward byte-for-byte from that snapshot.

- base_hash: the snapshot hash given in your prompt. Echo it verbatim. A different value means the file changed underneath you and your batch is rejected with the current hash.
- batches: one entry per changed section. "section" is the heading, e.g. "§5 Current work" (the "§N" alone also works). "body" is the new content for that section, everything BELOW the heading and its italic instruction line — never repeat the heading or the italic line.
- source_message_ids: the message IDs this batch's content came from.

Keep bodies within the per-section budgets in your prompt. When every changed section has been sent, reply with CHECKPOINT_COMPLETE. Do not edit CHECKPOINT_PATH directly; that path is only the fallback when this tool tells you to use it.`

export type ApplyOutcome =
  | { ok: true; applied: string[]; unknown: string[]; total: number }
  | { ok: false; kind: "stale-hash" | "unknown-section" | "fallback"; message: string }

/**
 * The whole CAS + budget decision, as a pure function over the attempt state.
 *
 * Split out of the tool so it is testable without Effect layers, and so the
 * tool itself stays a thin wire: resolve the attempt, read the file, decide,
 * render. Everything here mutates `patch` — that is the point: the decision and
 * the state transition must not be able to disagree.
 *
 * Order matters. The caller's token is checked FIRST, because a stale token is
 * a model error and must not consume the attempt's single re-snapshot.
 */
export function applyBatchDecision(input: {
  patch: PatchState
  baseHash: string
  batches: readonly PatchBatch[]
  /** Current checkpoint.md content, read by the caller. */
  onDisk: string
  limits: { maxBatches: number; tokenCeiling: number }
}): ApplyOutcome {
  const { patch, limits } = input

  if (patch.fallback) {
    return {
      ok: false,
      kind: "fallback",
      message:
        "This checkpoint attempt is on the legacy path (patch budget or base-hash conflict). Edit CHECKPOINT_PATH directly with write/edit instead of calling checkpoint_patch.",
    }
  }

  if (input.baseHash !== patch.baseHash) {
    return {
      ok: false,
      kind: "stale-hash",
      message: `base_hash does not match this attempt's snapshot. The correct value is ${patch.baseHash}. Resend the batch with that base_hash.`,
    }
  }

  // External edit — the only conflict source left now that the writer no longer
  // writes the file. One re-snapshot: rebase onto the new content and re-apply
  // the batches already accumulated, so the writer's earlier work survives.
  if (hashContent(input.onDisk) !== patch.baseHash) {
    if (patch.resnapshots >= 1) {
      patch.fallback = true
      return {
        ok: false,
        kind: "fallback",
        message:
          "checkpoint.md changed on disk again after a re-snapshot. Stop using checkpoint_patch and edit CHECKPOINT_PATH directly with write/edit.",
      }
    }
    patch.resnapshots += 1
    patch.base = input.onDisk
    patch.baseHash = hashContent(input.onDisk)
    // An external edit can also DELETE a heading. A batch accumulated before
    // the re-snapshot then names a section the new base no longer has, and
    // re-applying it would surface as an unknown section at preStop — a
    // corrective round the writer cannot fix, ending in an abandoned attempt.
    // Drop those here, where the new base is known.
    const rebased = indexSections(patch.base)
    patch.batches = patch.batches.filter((batch) => resolveSection(rebased, batch.section) >= 0)
  }

  // Resolve every incoming batch against the CURRENT base before touching the
  // attempt state. A batch naming a heading this document does not have is
  // DROPPED, not retained: keeping it would make the corrective round
  // impossible to pass — the writer resends with the right heading, the stale
  // entry is still in the list, and preStop reports the same unknown section
  // until the corrective ceiling abandons the attempt.
  const sections = indexSections(patch.base)
  const titleOf = (batch: PatchBatch): string | undefined => {
    const idx = resolveSection(sections, batch.section)
    return idx < 0 ? undefined : sections[idx].title
  }
  const resolved = input.batches.filter((batch) => titleOf(batch) !== undefined)
  const dropped = input.batches.filter((batch) => titleOf(batch) === undefined)

  // A batch for a section this attempt already has REPLACES it. Without that, a
  // writer that resends the whole set (the natural response to a rejection)
  // would grow the attempt past the batch ceiling and be forced onto the legacy
  // path for work it had already done.
  const next = patch.batches.slice()
  for (const batch of resolved) {
    const title = titleOf(batch)!
    const entry = { section: batch.section, body: batch.body, source_message_ids: batch.source_message_ids ?? [] }
    const at = next.findIndex((existing) => titleOf(existing) === title)
    if (at >= 0) next[at] = entry
    else next.push(entry)
  }

  if (next.length > limits.maxBatches) {
    patch.fallback = true
    return {
      ok: false,
      kind: "fallback",
      message: `Batch ceiling reached (${limits.maxBatches} batches per checkpoint). Stop using checkpoint_patch and edit CHECKPOINT_PATH directly with write/edit.`,
    }
  }

  // Recompute over the next unique-section set, never accumulate: a resent
  // section replaces its earlier body, so adding its tokens would double-count
  // the same section against the ceiling.
  const nextTokens = next.reduce((sum, batch) => sum + Token.estimate(batch.body), 0)
  if (nextTokens > limits.tokenCeiling) {
    patch.fallback = true
    return {
      ok: false,
      kind: "fallback",
      message: `Patch token ceiling reached (${limits.tokenCeiling} estimated tokens). Stop using checkpoint_patch and edit CHECKPOINT_PATH directly with write/edit.`,
    }
  }

  patch.batches = next
  patch.patchTokens = nextTokens

  if (dropped.length > 0) {
    // The sections that DID resolve are kept — they are real work — and the
    // writer gets one corrective round to resend the rest under a valid
    // heading. The dropped names are gone from the attempt, so the resend can
    // succeed.
    return {
      ok: false,
      kind: "unknown-section",
      message: [
        `Dropped batch(es) naming a section this checkpoint does not have: ${dropped
          .map((batch) => batch.section)
          .join(", ")}.`,
        resolved.length > 0
          ? `The other ${resolved.length} batch(es) were recorded — resend ONLY the dropped one(s), not the whole set.`
          : "Nothing was recorded.",
        `Valid headings: ${sections.map((section) => section.title).join(", ")}`,
      ].join(" "),
    }
  }

  const assembled = assemblePatch(patch)
  return { ok: true, applied: assembled.applied, unknown: assembled.unknown, total: patch.batches.length }
}

export const CheckpointPatchTool = Tool.define(
  "checkpoint_patch",
  Effect.gen(function* () {
    const config = yield* Config.Service
    const limits = (cfg: Config.Info) => ({
      maxBatches: cfg.checkpoint?.writer_patch_max_batches ?? 11,
      tokenCeiling: cfg.checkpoint?.writer_patch_token_ceiling ?? 50_000,
    })

    return {
      description: DESCRIPTION,
      parameters: z.object({
        base_hash: z.string().describe("sha256 of the checkpoint snapshot this batch applies to."),
        batches: z
          .array(
            z.object({
              section: z.string().describe('Section heading, e.g. "§5 Current work".'),
              body: z.string().describe("New body for that section (below the heading and italic line)."),
              source_message_ids: z.array(z.string()).default([]),
            }),
          )
          .min(1),
      }),
      execute: (params: { base_hash: string; batches: PatchBatch[] }, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const found = ctx.actorID ? CheckpointContext.findByActor(ctx.actorID, ctx.sessionID) : undefined
          const patch = found?.ctx.patch
          if (!found || !patch) {
            return yield* Effect.fail(
              new RecoverableError(
                "checkpoint_patch is only available to a checkpoint writer running in patch mode. Use write/edit on CHECKPOINT_PATH instead.",
              ),
            )
          }

          const onDisk = yield* Effect.promise(() => readCheckpoint(found.sessionID))
          const outcome = applyBatchDecision({
            patch,
            baseHash: params.base_hash,
            batches: params.batches,
            onDisk,
            limits: limits(yield* config.get()),
          })

          if (!outcome.ok) {
            return yield* Effect.fail(new RecoverableError(outcome.message))
          }

          return {
            title: "checkpoint_patch",
            output: [
              `Recorded ${params.batches.length} batch(es); ${outcome.total} total for this checkpoint.`,
              `Sections updated: ${outcome.applied.join(", ") || "(none)"}`,
              "Reply CHECKPOINT_COMPLETE when every changed section has been sent.",
            ].join("\n"),
            metadata: { batches: outcome.total, sections: outcome.applied },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
