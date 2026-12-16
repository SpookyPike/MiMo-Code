import fs from "fs/promises"
import type { Hooks, PluginInput } from "@mimo-ai/plugin"
import { Effect } from "effect"
import { Log } from "../util"
import type { ProjectID } from "../project/schema"
import type { SessionID } from "../session/schema"
import {
  runValidatorsForCkpt,
  runValidatorsForCkptContent,
  publishCheckpoint,
  buildExtractionReflection,
  buildReflectionMessage,
} from "../session/checkpoint-retry"
import { checkpointPath, memoryPath, notesPath } from "../session/checkpoint-paths"
import { assemblePatch, hashContent, indexSections } from "../session/checkpoint-merge"
import { NOTES_TEMPLATE } from "../session/checkpoint-templates"
import * as CheckpointContext from "../session/checkpoint-context"
import * as Telemetry from "../session/telemetry"

const log = Log.create({ service: "plugin.checkpoint-splitover" })

const EMPTY_CTX: CheckpointContext.CheckpointContext = {
  priorTitles: new Map<string, string>(),
  expectedRevisions: [],
}

/**
 * Whether `checkpoint.writer_patch` is configured — the SAME predicate the write
 * gate uses (tool/memory-path-guard.ts, assertCheckpointPatchWriteAllowed) when
 * no attempt is registered. Both sides must agree: the gate refuses a direct
 * checkpoint.md write in that state, so validating the file here would judge a
 * document nothing was allowed to write and loop the writer on `topic-missing`.
 *
 * Config comes over the plugin client, not Config.Service: this hook body is a
 * plain async function with no Effect context (same reasoning as
 * subagent-progress-checker.ts). Fails CLOSED — an unreadable config must not
 * resurrect the loop this branch exists to stop; abandoning only costs a
 * re-cover, since no publish record means the watermark stays put.
 */
async function checkpointPatchConfigured(client: PluginInput["client"]): Promise<boolean> {
  try {
    const res = await client.config.get()
    // Structural cast: the generated SDK config type lags the engine schema.
    const data = res?.data as { checkpoint?: { writer_patch?: boolean } } | undefined
    return data?.checkpoint?.writer_patch === true
  } catch {
    return true
  }
}

export async function CheckpointSplitoverPlugin(pluginInput: PluginInput): Promise<Hooks> {
  const projectID = pluginInput.project.id as ProjectID

  return {
    "actor.preStop": {
      matcher: { agentType: { include: ["checkpoint-writer"] } },
      run: async (input, output) => {
        // Bookkeeping (CheckpointContext) and file paths (checkpointPath) are keyed
        // on the PARENT session — the writer runs in a child session post-Axis-A but
        // writes to the parent's artifacts. Fall back to input.sessionID for spawn
        // shapes where parent === sessionID (dream/distill don't get the child redirect).
        const sessionID = (input.parentSessionID ?? input.sessionID) as SessionID
        const attempt = CheckpointContext.get(sessionID, input.actorID)
        try {
          if (!attempt) {
            // No registered attempt. With patch mode configured the write gate is
            // refusing this writer's direct checkpoint.md writes, so the disk copy
            // is NOT a candidate for this fire: legacy-validating it would report
            // `topic-missing` against a file the writer was never allowed to touch,
            // and reflect until MAX_PRE_REACT. Abandon instead — no publish record,
            // no watermark advance, the next threshold re-covers the range.
            if (await checkpointPatchConfigured(pluginInput.client)) {
              log.warn(
                "no CheckpointContext entry for this writer while patch mode is configured — abandoning without publish",
                {
                  sessionID,
                  actorID: input.actorID,
                },
              )
              Telemetry.record("checkpoint.patch.abandoned", {
                session_id: sessionID,
                writer_actor_id: input.actorID,
                kind: "no-attempt",
              })
              return
            }
            // Patch mode off: the pre-existing legacy flow, unchanged.
            return await runLegacyMode(sessionID, input.actorID, EMPTY_CTX, output, projectID)
          }
          if (attempt.patch) return await runPatchMode(sessionID, input.actorID, attempt, output, projectID)
          return await runLegacyMode(sessionID, input.actorID, attempt, output, projectID)
        } catch (err) {
          log.error("checkpoint-splitover hook failed", { err, sessionID, actorID: input.actorID })
        }
      },
    },
  }
}

/**
 * LEGACY mode: the writer edited checkpoint.md in place, so the disk copy IS
 * the candidate and the disk-reading validator is correct.
 *
 * A clean validation records the publication here — there is no rename to
 * perform, the content is already at its final path — and that record is what
 * lets the settle watcher advance the watermark. Without it a successful legacy
 * writer would never commit, which is why this hook, not the actor outcome,
 * owns the decision.
 */
async function runLegacyMode(
  sessionID: SessionID,
  actorID: string,
  ctx: CheckpointContext.CheckpointContext,
  output: { continue?: boolean; reason?: string },
  projectID: ProjectID,
): Promise<void> {
  // Read once: the candidate AND the evidence that this fire produced it.
  const onDisk = await Bun.file(checkpointPath(sessionID))
    .text()
    .catch(() => "")
  const violations = await runValidatorsForCkptContent(onDisk, {
    priorTitles: ctx.priorTitles,
    expectedRevisions: ctx.expectedRevisions,
    projectID,
    sessionID,
  })
  if (violations.length === 0) {
    await recordLegacyPublish(sessionID, actorID, ctx, onDisk, projectID)
    return
  }

  const paths = { checkpoint: checkpointPath(sessionID), memory: memoryPath(projectID) }
  const extractRequired = violations.filter((v) => v.severity === "extract-required")
  const errors = violations.filter((v) => v.severity === "error")
  if (extractRequired.length > 0) {
    output.continue = true
    output.reason =
      buildExtractionReflection(extractRequired) +
      (errors.length > 0 ? `\n\n${buildReflectionMessage(errors, paths)}` : "")
    return
  }

  if (errors.length > 0) {
    output.continue = true
    output.reason = buildReflectionMessage(errors, paths)
    return
  }
  // warn-only → fall through, leave output untouched. A warn-only fire still
  // published: the content is on disk and nothing blocks the watermark.
  await recordLegacyPublish(sessionID, actorID, ctx, onDisk, projectID)
}

/**
 * Notes reset, harness-side and strictly after publication.
 *
 * The model used to do this as its last tool call; a crash between that reset
 * and the rename lost every entry it had just cleared. Here the entries are
 * already in the published checkpoint, so the reset can only ever be redundant.
 * Also runs after a FALLBACK fire: that attempt started in patch mode, where
 * the prompt forbids the model from touching notes.md, so skipping the reset
 * there would leave every entry in place forever — duplicated into rebuilds and
 * permanently "unreconciled" for the no-work gate.
 */
async function resetNotes(sessionID: SessionID, actorID: string): Promise<void> {
  await fs.writeFile(notesPath(sessionID), NOTES_TEMPLATE, "utf-8").catch((err) => {
    log.warn("notes reset after publish failed; notes.md left as-is", { err, sessionID })
  })
  Telemetry.record("checkpoint.notes_reset", { session_id: sessionID, writer_actor_id: actorID })
}

/**
 * PATCH mode: checkpoint.md on disk is UNCHANGED until publication, so the
 * candidate is the assembled in-memory document. Validating the disk here
 * would report `topic-missing` on every preStop and loop the writer up to
 * MAX_PRE_REACT against a file it was never supposed to have written.
 *
 * Order is the contract: assemble → validate → publish (tmp + fsync + rename +
 * publish record) → notes reset. preStop runs before outcome resolution, so the
 * rename always precedes the watermark advance.
 */
async function runPatchMode(
  sessionID: SessionID,
  actorID: string,
  ctx: CheckpointContext.CheckpointContext,
  output: { continue?: boolean; reason?: string },
  projectID: ProjectID,
): Promise<void> {
  const patch = ctx.patch
  if (!patch) return

  // A fallback attempt is a LEGACY attempt. The tool told the writer to stop
  // sending batches and edit CHECKPOINT_PATH directly, and the writer did. The
  // assembled document (base + the batches that predate the fallback) is
  // therefore NOT the candidate — publishing it would overwrite those direct
  // edits with a stale base and advance the watermark over a span whose real
  // content was just discarded. Validate what is actually on disk instead.
  if (patch.fallback) return runLegacyMode(sessionID, actorID, ctx, output, projectID)

  const maxCorrective = patch.maxCorrectiveRounds

  const corrective = async (reason: string, kind: string): Promise<void> => {
    const live = CheckpointContext.peek(sessionID, actorID)
    if (live?.patch && live.patch.correctiveRounds < maxCorrective) {
      live.patch.correctiveRounds += 1
      output.continue = true
      output.reason = reason
      return
    }
    // Ceiling reached with the document still invalid: do NOT publish. No
    // publish record means the settle watcher leaves the watermark alone, so
    // the next threshold re-covers this range instead of skipping it. This is
    // the MAX_PRE_REACT give-up path, and it is why the gate is not the actor
    // outcome — spawn.ts reports success here.
    log.warn("checkpoint patch attempt exhausted its corrective rounds without a valid document", {
      sessionID,
      actorID,
      kind,
    })
    Telemetry.record("checkpoint.patch.abandoned", { session_id: sessionID, writer_actor_id: actorID, kind })
  }

  // A MEMORY.md-only fire under patch mode sends no batch: the writer only
  // edited the attributed project memory, so an empty batch list is legitimate
  // when the memory hash moved.
  const memoryChanged = await memoryChangedSinceStart(projectID, ctx)
  if (patch.batches.length === 0 && !memoryChanged) {
    return corrective(
      "No checkpoint_patch batch was received, so nothing would be published. Send one batch per CHANGED section through `checkpoint_patch` with the BASE_HASH from your prompt, then reply CHECKPOINT_COMPLETE.",
      "no-batches",
    )
  }

  const assembled = assemblePatch(patch)
  const violations = await runValidatorsForCkptContent(assembled.content, {
    priorTitles: ctx.priorTitles,
    expectedRevisions: ctx.expectedRevisions,
    projectID,
    sessionID,
  })

  const extractRequired = violations.filter((v) => v.severity === "extract-required")
  const errors = violations.filter((v) => v.severity === "error")
  if (extractRequired.length > 0) {
    // Extraction has its own one-shot budget: it does not spend a corrective
    // validation round (`writer_patch_max_corrective_rounds` defaults to 1 for
    // real validation errors). A second extraction request is abandoned.
    const reason =
      buildExtractionReflection(extractRequired, { patchMode: true }) +
      (errors.length > 0
        ? `\n\n${buildReflectionMessage(
            errors,
            { checkpoint: checkpointPath(sessionID), memory: memoryPath(projectID) },
            { patchMode: true },
          )}`
        : "")
    const live = CheckpointContext.peek(sessionID, actorID)
    if (live?.patch && live.patch.extractRounds < 1) {
      live.patch.extractRounds += 1
      output.continue = true
      output.reason = reason
      return
    }
    log.warn("checkpoint patch attempt exhausted its extraction round without a valid document", {
      sessionID,
      actorID,
      kind: "extract-required",
    })
    Telemetry.record("checkpoint.patch.abandoned", {
      session_id: sessionID,
      writer_actor_id: actorID,
      kind: "extract-required",
    })
    return
  }

  if (errors.length > 0) {
    // Point the reflection at the path the writer can actually see. Under patch
    // mode the file does not contain its work yet, so the message tells it to
    // resend a batch rather than to re-read a stale document.
    return corrective(
      buildReflectionMessage(
        errors,
        {
          checkpoint: checkpointPath(sessionID),
          memory: memoryPath(projectID),
        },
        { patchMode: true },
      ) +
        "\n\nNOTE: checkpoint.md does not yet contain this fire's patches. Fix the problems by sending corrected `checkpoint_patch` batches — do not try to read them back from CHECKPOINT_PATH.",
      "validation-errors",
    )
  }

  if (assembled.unknown.length > 0) {
    // An unknown heading is a stale snapshot, not a bad document: the batch was
    // dropped, so the section it meant to change is still carried forward. Worth
    // one corrective round rather than silently publishing a half-applied patch.
    return corrective(
      `These batch sections do not match any heading in the checkpoint: ${assembled.unknown.join(", ")}. Valid headings are: ${indexSections(patch.base)
        .map((section) => section.title)
        .join(", ")}. Resend those batches with a correct section name.`,
      "unknown-section",
    )
  }

  // The same "prove THIS fire published" rule the legacy path enforces, plus
  // the MEMORY-only rule: a fire is accepted when EITHER file changed. A no-op
  // batch whose assembled document round-trips to the base changed nothing, and
  // a bare notes drain is not progress either.
  const checkpointChanged = hashContent(assembled.content) !== patch.baseHash
  if (!checkpointChanged && !memoryChanged) {
    log.warn("assembled checkpoint and MEMORY.md are identical to the pre-fire documents — not publishing", {
      sessionID,
      actorID,
    })
    Telemetry.record("checkpoint.publish.no_change", { session_id: sessionID, writer_actor_id: actorID })
    return
  }

  if (checkpointChanged) {
    try {
      await Effect.runPromise(
        publishCheckpoint({ sessionID, actorID, content: assembled.content }),
      )
    } catch (err) {
      log.error("checkpoint publication failed; watermark will not advance", { err, sessionID, actorID })
      Telemetry.record("checkpoint.publish.failed", { session_id: sessionID, writer_actor_id: actorID })
      return
    }
    // Notes reset, HARNESS-side and strictly after publication. Only a real
    // checkpoint.md change drains notes; a MEMORY-only publish did not
    // reconcile them.
    await resetNotes(sessionID, actorID)
  } else {
    // MEMORY-only change: checkpoint.md is byte-identical to the snapshot, so
    // skip the no-op rename and record the publication directly.
    CheckpointContext.recordPublish(sessionID, actorID, { checkpointChanged: false })
  }
}

/**
 * Record a publication that needed no rename (legacy in-place mode). Same
 * record, same meaning: "this actor's content passed validation and is at its
 * final path".
 */
async function recordLegacyPublish(
  sessionID: SessionID,
  actorID: string,
  ctx: CheckpointContext.CheckpointContext,
  onDisk: string,
  projectID: ProjectID,
): Promise<void> {
  // A valid file is not proof that THIS fire wrote it. On the legacy path the
  // writer edits in place and leaves no other trace, so a fire that wrote
  // nothing still leaves a valid file behind from a previous fire — and
  // recording a publish for it would advance the watermark over a span nothing
  // covers. The pre-fire hashes are the only evidence of a real write; unknown
  // (no captured hash) is treated as "not proven": re-cover, never skip. A
  // MEMORY-only change still counts as progress.
  const checkpointChanged =
    ctx.checkpointHashAtStart !== undefined && hashContent(onDisk) !== ctx.checkpointHashAtStart
  const memoryChanged = await memoryChangedSinceStart(projectID, ctx)
  if (!checkpointChanged && !memoryChanged) {
    log.warn("checkpoint writer left checkpoint.md and MEMORY.md unchanged — not recording a publication", {
      sessionID,
      actorID,
    })
    Telemetry.record("checkpoint.publish.no_change", { session_id: sessionID, writer_actor_id: actorID })
    return
  }
  CheckpointContext.recordPublish(sessionID, actorID, { checkpointChanged })
  // A fire that began in patch mode never had the model-driven reset, so the
  // harness still owns it — but only a real checkpoint.md change drains notes.
  // A pure legacy fire keeps the model-driven reset.
  if (ctx.patch && checkpointChanged) return resetNotes(sessionID, actorID)
}

async function memoryChangedSinceStart(
  projectID: ProjectID,
  ctx: CheckpointContext.CheckpointContext,
): Promise<boolean> {
  // Requires BOTH attribution (the memory guard allowed THIS writer to touch
  // MEMORY.md) and a hash difference; another session or the main agent editing
  // project memory is not this writer's progress.
  if (!ctx.memoryTouchedByWriter) return false
  if (ctx.memoryHashAtStart === undefined) return false
  const onDisk = await Bun.file(memoryPath(projectID))
    .text()
    .catch(() => "")
  return hashContent(onDisk) !== ctx.memoryHashAtStart
}