import { describe, expect, test } from "bun:test"
import path from "node:path"

// The checkpoint-writer prompt tells the writer to reproduce things verbatim
// into checkpoint.md / MEMORY.md / progress.md / notes.md. A credential in a
// command line, a quote or an "exact-form literal" therefore reaches permanent
// memory. The SECRET EXCLUSION block is the single override for all of them.
//
// Invariant pinned here: no copy mandate exists without a carve-out. Deleting
// the exclusion block, or adding a mandate that does not point at it, fails.
const PROMPT_PATH = path.join(import.meta.dir, "..", "..", "src", "agent", "prompt", "checkpoint-writer.txt")
const LINES = (await Bun.file(PROMPT_PATH).text()).split("\n")

/** A copy mandate: a line directing verbatim / byte-for-byte / exact-form reproduction. */
const MANDATE = /\b(verbatim|byte-for-byte|exact-form)\b/i
const POINTER = /SECRET EXCLUSION/i

const blockStart = LINES.findIndex((line) => line.startsWith("SECRET EXCLUSION"))
const blockEnd = blockStart === -1 ? -1 : LINES.findIndex((line, i) => i > blockStart && line.trim() === "") - 1

/** Blank-line-delimited paragraph containing `index`, whitespace-normalised so a reflowed pointer still counts. */
function blockOf(index: number): string {
  let start = index
  while (start > 0 && LINES[start - 1].trim() !== "") start--
  let end = index
  while (end < LINES.length - 1 && LINES[end + 1].trim() !== "") end++
  return LINES.slice(start, end + 1).join("\n").replace(/\s+/g, " ")
}

// Mandates outside the exclusion block: the block's own prose names the rules
// it overrides, and is not itself a mandate.
const mandates = LINES.map((line, index) => ({ line, index })).filter(
  ({ line, index }) => MANDATE.test(line) && !(blockStart !== -1 && index >= blockStart && index <= blockEnd),
)

describe("checkpoint-writer prompt: secret exclusion", () => {
  test("the SECRET EXCLUSION block exists and precedes the first copy mandate", () => {
    expect(blockStart).toBeGreaterThan(-1)
    expect(blockEnd).toBeGreaterThan(blockStart)
    // Guards the detector itself: a prompt with no mandate left would make the
    // ordering assertion vacuous.
    expect(mandates.length).toBeGreaterThan(0)
    expect(mandates[0].index).toBeGreaterThan(blockEnd)
  })

  test("every copy mandate is qualified by the exclusion", () => {
    const unqualified = mandates.filter(({ index }) => !POINTER.test(blockOf(index))).map(({ line, index }) => `${index + 1}: ${line.trim()}`)
    expect(unqualified).toEqual([])
  })

  test("the exclusion block states the override, the placeholder and the protected files", () => {
    const block = LINES.slice(blockStart, blockEnd + 1).join("\n")
    expect(block).toMatch(/OVERRIDES EVERY/)
    expect(block).toContain("<redacted:")
    expect(block).toMatch(/\bcredential/i)
    for (const file of ["checkpoint.md", "MEMORY.md", "progress.md", "notes.md"]) expect(block).toContain(file)
  })
})