import type { SessionID, MessageID } from "./schema"

/**
 * One section-level patch batch, as delivered by the `checkpoint_patch` tool.
 *
 * A batch carries only the sections that CHANGED. Everything the model does not
 * name is copied byte-for-byte out of the captured base, so an unchanged
 * section can never drift between two fires.
 */
export type PatchBatch = {
  /** Section heading, e.g. "§5 Current work" (see resolveSection). */
  section: string
  /** New body for that section, everything after the heading + italic line. */
  body: string
  /** Message IDs this batch's content came from (provenance, not a gate). */
  source_message_ids: string[]
}

/**
 * Patch-writer attempt state (plan §2). Present only while
 * `checkpoint.writer_patch` is on; absent means the legacy in-place flow, where
 * the writer edits checkpoint.md itself and preStop validates from disk.
 */
export type PatchState = {
  /**
   * checkpoint.md content captured when the writer started — the merge base
   * every batch applies to. Deliberately a single captured snapshot: batches
   * accumulated across the attempt all reference this one base, so a batch
   * arriving late cannot be merged onto a half-updated document.
   */
  base: string
  /** sha256 of `base`; the CAS token the model must echo as `base_hash`. */
  baseHash: string
  /** Batches accumulated across the attempt, in arrival order. */
  batches: PatchBatch[]
  /** External-edit re-snapshots already taken. The contract allows exactly one. */
  resnapshots: number
  /** Out of budget or conflicting → the writer must use the legacy path. */
  fallback: boolean
  /** Corrective rounds already requested at preStop. */
  correctiveRounds: number
  /** Extraction rounds already requested at preStop (capped separately, < 1). */
  extractRounds: number
  /** Ceiling captured at spawn from checkpoint.writer_patch_max_corrective_rounds. */
  maxCorrectiveRounds: number
  /** Estimated tokens across all accumulated batch bodies (budget proxy). */
  patchTokens: number
}

/**
 * Written by `publishCheckpoint` and read by the settle watcher. Its presence
 * means "this actor's content passed the content validator AND landed on disk
 * via rename" — the only condition under which the watermark may advance.
 *
 * Load-bearing: `actor/spawn.ts` delivers `status: "success"` even when the
 * preStop hook gave up after MAX_PRE_REACT with unresolved errors, so actor
 * outcome alone is not evidence that a valid file exists.
 */
export type PublishRecord = {
  /** Message the published content covers, for observability only. */
  endMessageID?: MessageID
  /** False for a MEMORY-only publish (checkpoint.md itself did not change). */
  checkpointChanged?: boolean
}

export type CheckpointContext = {
  /** Prior Discovered entries: title -> normalized block (identity for carry-forward). */
  priorTitles: Map<string, string>
  expectedRevisions: { id: string; expectedText: string }[]
  /**
   * sha256 of `checkpoint.md` as it stood when this fire started.
   *
   * The publish record must prove THIS fire published, not that a valid file
   * happens to exist. On the legacy path the writer edits in place and leaves
   * no other trace, so the only evidence that the content is new is that the
   * file changed. Without it a fire that wrote nothing still records a publish
   * — a previous fire's valid file passes validation — and the watermark
   * advances over a span nothing covers. Absent means "unknown", and unknown
   * is treated as "not proven": an extra re-cover, never a silent gap.
   */
  checkpointHashAtStart?: string
  /**
   * sha256 of `MEMORY.md` when this fire started. A MEMORY-only change is still
   * progress: it is accepted when `checkpointChanged || memoryChanged`, and
   * absent means "unknown" (not proven, same as checkpointHashAtStart).
   */
  memoryHashAtStart?: string
  /**
   * Set by the memory write guard when this writer is allowed to edit the
   * project MEMORY.md. A MEMORY.md hash change alone can come from the main
   * agent or another session, so a MEMORY-only publish requires THIS
   * attribution too.
   */
  memoryTouchedByWriter?: boolean
  /**
   * Child session this writer runs in. Writers spawn in a fresh child session
   * per fire, so their actorIDs collide across sessions (`checkpoint-writer-1`)
   * — the actor lookup disambiguates on this id.
   */
  writerSessionID?: SessionID
  patch?: PatchState
}

const store = new Map<string, CheckpointContext>()

/**
 * Publish records live in their own store rather than on the attempt context.
 *
 * They answer a question about the SESSION's durable state ("did this actor's
 * content pass validation and land on disk?"), not about the attempt's
 * bookkeeping, and they must be recordable even when the attempt context is
 * absent — a publication is a fact about the file, not about the writer's
 * in-memory slot.
 */
const publishRecords = new Map<string, PublishRecord>()

function key(sessionID: SessionID, actorID: string): string {
  return `${sessionID}:${actorID}`
}

export function set(sessionID: SessionID, actorID: string, ctx: CheckpointContext): void {
  // Writer actorIDs repeat across fires (`checkpoint-writer-1`): a new attempt
  // taking this slot must not see the previous writer's publish record.
  publishRecords.delete(key(sessionID, actorID))
  store.set(key(sessionID, actorID), ctx)
}

export function get(sessionID: SessionID, actorID: string): CheckpointContext | undefined {
  const ctx = store.get(key(sessionID, actorID))
  if (!ctx) return undefined
  return structuredClone(ctx)
}

/**
 * Live (non-cloned) view for in-place mutation — `publishCheckpoint` records the
 * publication, the `checkpoint_patch` tool accumulates batches, and preStop
 * counts corrective rounds. `get` clones, which is right for readers and wrong
 * for every one of those.
 */
export function peek(sessionID: SessionID, actorID: string): CheckpointContext | undefined {
  return store.get(key(sessionID, actorID))
}

/**
 * Resolve the entry for an actor whose parent session is not in hand. The
 * `checkpoint_patch` tool runs in the writer's CHILD session but the entry is
 * keyed on the PARENT (the writer writes the parent's artifacts), and the tool
 * context carries no parentSessionID.
 *
 * Writer actorIDs are NOT unique across sessions: every writer spawns in a
 * fresh child session, so `allocateActorID(childSession, "checkpoint-writer")`
 * always yields `checkpoint-writer-1`. Callers that know their own child
 * session (`ctx.sessionID`) pass it to disambiguate; without it the first
 * matching entry wins (tests / legacy callers).
 */
export function findByActor(
  actorID: string,
  writerSessionID?: SessionID,
): { sessionID: SessionID; ctx: CheckpointContext } | undefined {
  const suffix = `:${actorID}`
  for (const [k, ctx] of store) {
    if (!k.endsWith(suffix)) continue
    if (writerSessionID !== undefined && ctx.writerSessionID !== writerSessionID) continue
    return { sessionID: k.slice(0, k.length - suffix.length) as SessionID, ctx }
  }
  return undefined
}

export function recordPublish(sessionID: SessionID, actorID: string, record: PublishRecord = {}): void {
  publishRecords.set(key(sessionID, actorID), { checkpointChanged: true, ...record })
}

/**
 * Attribute a project-MEMORY.md write to the checkpoint attempt that owns the
 * writer. Keyed by (ACTOR, writer child session): the writer's tool calls run in
 * its CHILD session while the attempt context is stored under the PARENT +
 * actor id, and actorIDs collide across sessions.
 */
export function markMemoryWrite(actorID: string, writerSessionID?: SessionID): void {
  const entry = findByActor(actorID, writerSessionID)
  if (entry) entry.ctx.memoryTouchedByWriter = true
}

export function getPublish(sessionID: SessionID, actorID: string): PublishRecord | undefined {
  return publishRecords.get(key(sessionID, actorID))
}

/**
 * Drop an attempt's entries. With `writerSessionID`, a slot that already holds
 * a DIFFERENT writer's context (a queued successor reused the same actorID) is
 * left alone — the settling writer must not evict it.
 */
export function remove(sessionID: SessionID, actorID: string, writerSessionID?: SessionID): void {
  const k = key(sessionID, actorID)
  if (writerSessionID !== undefined) {
    const current = store.get(k)
    if (current && current.writerSessionID !== undefined && current.writerSessionID !== writerSessionID) return
  }
  store.delete(k)
  publishRecords.delete(k)
}

/** Test-only escape hatch. Resets store between tests. */
export function _reset(): void {
  store.clear()
  publishRecords.clear()
}

/** Test-only escape hatch. Returns total entry count. */
export function _size(): number {
  return store.size
}