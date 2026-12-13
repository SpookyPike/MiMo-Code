import { createHash } from "node:crypto"
import type { PatchBatch, PatchState } from "./checkpoint-context"

/**
 * Pure merge layer for the patch writer (plan §2) — no Effect, no I/O, no tool
 * machinery, so `session/checkpoint.ts` can import it without pulling the tool
 * registry into the session module graph (tool/index → registry → checkpoint is
 * a real cycle).
 */

export type Section = {
  title: string
  /** Index of the "## " heading line. */
  start: number
  /** End of the heading line plus its contiguous italic instruction lines. */
  headEnd: number
  /** Start of the next section (or EOF). */
  end: number
}

const HEADING_RE = /^## (.+)$/gm
const HEAD_RE = /^(?:\r?\n)*(?:_[^\n]*_(?:\r?\n)?)*/

/**
 * Split a checkpoint document into `## ` sections. `headEnd` deliberately keeps
 * the heading AND the italic `_instruction_` line under it: the writer is told
 * never to modify either, and keeping them out of the replaceable body means a
 * patch can never destroy the template's structure.
 */
export function indexSections(content: string): Section[] {
  const heads: { title: string; idx: number; lineEnd: number }[] = []
  HEADING_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = HEADING_RE.exec(content)) !== null) {
    heads.push({ title: m[1].trim(), idx: m.index, lineEnd: m.index + m[0].length })
  }
  return heads.map((h, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].idx : content.length
    const rest = content.slice(h.lineEnd, end)
    const head = HEAD_RE.exec(rest)
    return { title: h.title, start: h.idx, headEnd: h.lineEnd + (head ? head[0].length : 0), end }
  })
}

/**
 * Resolve a batch's `section` against the document's headings. Accepts the full
 * title ("§5 Current work"), the bare number ("§5"), or either with a leading
 * "## ". Matching requires a boundary after the name so "§1" cannot select
 * "§10 Design decisions".
 */
export function resolveSection(sections: Section[], name: string): number {
  const want = name.trim().replace(/^#+\s*/, "").trim().toLowerCase()
  if (!want) return -1
  for (let i = 0; i < sections.length; i++) {
    const title = sections[i].title.toLowerCase()
    if (title === want) return i
  }
  for (let i = 0; i < sections.length; i++) {
    const title = sections[i].title.toLowerCase()
    if (title.startsWith(`${want} `) || title.startsWith(`${want}:`)) return i
  }
  return -1
}

/**
 * Merge batches onto one base. Sections not named in any batch are copied out
 * of the base verbatim; a later batch for the same section replaces an earlier
 * one (the writer's newest statement about a section wins).
 */
export function applySectionBatches(
  base: string,
  batches: readonly PatchBatch[],
): { content: string; applied: string[]; unknown: string[] } {
  const sections = indexSections(base)
  const replacement = new Map<number, string>()
  const applied: string[] = []
  const unknown: string[] = []

  for (const batch of batches) {
    const idx = resolveSection(sections, batch.section)
    if (idx < 0) {
      unknown.push(batch.section)
      continue
    }
    replacement.set(idx, batch.body)
    applied.push(sections[idx].title)
  }

  let out = ""
  let cursor = 0
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i]
    out += base.slice(cursor, section.headEnd)
    const body = replacement.get(i)
    if (body === undefined) {
      // Byte-identical carry-forward — this is the whole point of a patch.
      out += base.slice(section.headEnd, section.end)
    } else {
      out += "\n" + body.replace(/\s+$/, "") + "\n\n"
    }
    cursor = section.end
  }
  out += base.slice(cursor)

  return { content: out, applied, unknown }
}

export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex")
}

/**
 * The assembled document for an attempt: one base, every accumulated batch.
 * Returns `unknown` sections so the caller can report a batch that named a
 * heading this document does not have (a stale snapshot's heading, usually).
 */
export function assemblePatch(patch: PatchState): {
  content: string
  applied: string[]
  unknown: string[]
} {
  return applySectionBatches(patch.base, patch.batches)
}
