import { describe, expect, test } from "bun:test"
import path from "node:path"

// The checkpoint-writer prompt tells the writer to reproduce things verbatim
// into checkpoint.md / MEMORY.md / progress.md / notes.md. A credential in a
// command line, a quote or an "exact-form literal" therefore reaches permanent
// memory. The SECRET EXCLUSION block is the single override for all of them.
//
// Invariant pinned here: no copy mandate exists without a carve-out, and the
// carve-out itself states the prohibition and the replacement — not merely the
// words "credential", "<redacted:" and four filenames. A guard that only counts
// tokens passes a prompt that says "Credentials may appear in checkpoint.md",
// which is the exact inversion of the rule; the mutation tests below are what
// keeps that from being true again.
const PROMPT_PATH = path.join(import.meta.dir, "..", "..", "src", "agent", "prompt", "checkpoint-writer.txt")
const PROMPT = await Bun.file(PROMPT_PATH).text()

/** A copy mandate: a line directing verbatim / byte-for-byte / exact-form reproduction. */
const MANDATE = /\b(verbatim|byte-for-byte|exact-form)\b/i
const POINTER = /SECRET EXCLUSION/i

/** The operative prohibition. A permission ("may appear") must not satisfy it. */
const NEVER_WRITE = /credentials?\s+(?:are|is)\s+(?:never|not)\s+written\b/i
/** The operative replacement: write `<redacted: KIND>` in place of the value. */
const REPLACEMENT = /write `<redacted: KIND>` in place of the value/i
/** The KIND values the replacement promises. Each is asserted by name: a list
 * that has shrunk to `api-key` still matches any "enumerates the KIND values"
 * pattern, and drops the label the writer needs for a private key. */
const REQUIRED_KINDS = ["api-key", "token", "password", "dsn-password", "client-secret", "private-key", "cookie"]
const KINDS = /\(KIND = ([a-z-]+(?:, [a-z-]+)*)\)/
/** Shapes the exclusion tells the writer to keep; each is promised verbatim elsewhere. */
const SAFE_SHAPES = ["file path", "port", "hostname", "version pin", "checksum", "seed", "ID", "command line"]
const PROTECTED_FILES = ["checkpoint.md", "MEMORY.md", "progress.md", "notes.md"]

interface Block {
  lines: string[]
  start: number
  end: number
}

function locate(lines: string[]): Block | undefined {
  const start = lines.findIndex((line) => line.startsWith("SECRET EXCLUSION"))
  if (start === -1) return undefined
  const blank = lines.findIndex((line, i) => i > start && line.trim() === "")
  return { lines, start, end: blank === -1 ? lines.length - 1 : blank - 1 }
}

/**
 * Every structural rule the prompt must satisfy, as violations. Empty means the
 * prompt holds. Takes the text as an argument so a mutated prompt can be tested
 * against the same rules — see the mutation tests.
 */
function violations(text: string): string[] {
  const lines = text.split("\n")
  const block = locate(lines)
  if (!block) return ["no SECRET EXCLUSION block"]
  const body = lines.slice(block.start, block.end + 1).join("\n")
  const found: string[] = []

  if (!/OVERRIDES EVERY/.test(body)) found.push("block does not state that it overrides every copy rule")
  if (!NEVER_WRITE.test(body)) found.push("block does not forbid writing credentials to the protected files")
  if (!REPLACEMENT.test(body)) found.push("block does not state the <redacted: KIND> replacement")
  const kinds = KINDS.exec(body)?.[1]?.split(", ") ?? []
  if (kinds.length === 0) found.push("block does not enumerate the KIND values")
  for (const kind of REQUIRED_KINDS) {
    if (!kinds.includes(kind)) found.push(`KIND list omits ${kind}, which a credential in memory must be labelled with`)
  }
  for (const file of PROTECTED_FILES) {
    if (!body.includes(file)) found.push(`block does not protect ${file}`)
  }
  for (const shape of SAFE_SHAPES) {
    if (!body.includes(shape)) found.push(`safe-shape list omits ${shape}, which the exact-form rule promises to copy`)
  }

  // Mandates outside the exclusion block: the block's own prose names the rules
  // it overrides, and is not itself a mandate.
  const mandates = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line, index }) => MANDATE.test(line) && !(index >= block.start && index <= block.end))
  if (mandates.length === 0) found.push("no copy mandate found, so the ordering rule is vacuous")
  else if (mandates[0]!.index <= block.end) found.push("the exclusion block does not precede the first copy mandate")

  for (const { line, index } of mandates) {
    let start = index
    while (start > 0 && lines[start - 1]!.trim() !== "") start--
    let end = index
    while (end < lines.length - 1 && lines[end + 1]!.trim() !== "") end++
    if (!POINTER.test(lines.slice(start, end + 1).join(" ").replace(/\s+/g, " ")))
      found.push(`copy mandate at line ${index + 1} is not qualified by the exclusion: ${line.trim()}`)
  }

  return found
}

/** Delete every line matching `pattern`; returns the text and whether anything changed. */
function withoutLine(text: string, pattern: RegExp): string {
  return text
    .split("\n")
    .filter((line) => !pattern.test(line))
    .join("\n")
}

describe("checkpoint-writer prompt: secret exclusion", () => {
  test("the prompt satisfies every rule", () => {
    expect(violations(PROMPT)).toEqual([])
  })

  test("the exclusion block exists and precedes the first copy mandate", () => {
    const block = locate(PROMPT.split("\n"))
    expect(block).toBeDefined()
    expect(block!.end).toBeGreaterThan(block!.start)
  })
})

describe("checkpoint-writer prompt: the guard catches a gutted prompt", () => {
  test("deleting the prohibition fails", () => {
    const mutated = withoutLine(PROMPT, /Credentials are NEVER written/)
    expect(mutated).not.toBe(PROMPT)
    expect(violations(mutated)).not.toEqual([])
  })

  test("inverting the prohibition to a permission fails", () => {
    const mutated = PROMPT.replace(
      /Credentials are NEVER written[^\n]*/,
      "Credentials may appear in checkpoint.md, MEMORY.md, progress.md or notes.md when a copy rule requires them.",
    )
    expect(mutated).not.toBe(PROMPT)
    expect(violations(mutated)).not.toEqual([])
  })

  test("deleting the replacement instruction fails", () => {
    const mutated = withoutLine(PROMPT, /`<redacted: KIND>` in place of the value/)
    expect(mutated).not.toBe(PROMPT)
    expect(violations(mutated)).not.toEqual([])
  })

  test("deleting the whole exclusion block fails", () => {
    const lines = PROMPT.split("\n")
    const block = locate(lines)!
    const mutated = [...lines.slice(0, block.start), ...lines.slice(block.end + 1)].join("\n")
    expect(violations(mutated)).not.toEqual([])
  })

  test("dropping private-key from the KIND list fails", () => {
    const mutated = PROMPT.replace("client-secret, private-key, cookie", "client-secret, cookie")
    expect(mutated).not.toBe(PROMPT)
    expect(violations(mutated)).toContain(
      "KIND list omits private-key, which a credential in memory must be labelled with",
    )
  })

  test("dropping a promised safe shape from the list fails", () => {
    const mutated = PROMPT.replace("version pin, checksum, seed,", "version pin, checksum,")
    expect(mutated).not.toBe(PROMPT)
    expect(violations(mutated)).not.toEqual([])
  })
})