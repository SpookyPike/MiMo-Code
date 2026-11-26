import { describe, expect, test } from "bun:test"
import path from "node:path"

const PROMPT_PATH = path.join(import.meta.dir, "..", "..", "src", "agent", "prompt", "checkpoint-writer.txt")
const PROMPT = await Bun.file(PROMPT_PATH).text()
const CLAUSES = PROMPT.split(/[\n.!?;]+/).map((clause) => clause.trim())
const PROHIBITION = /\b(?:never|do not|must not|without)\b/i

const REVERSALS = [
  /\b(?:discard|ignore|disregard|drop|reject)\b.*\b(?:new(?:er)?|latest|contradict(?:ing|ory))\b.*\bevidence\b/i,
  /\b(?:prefer|retain|keep|preserve|favor|favour)\b.*\b(?:old(?:er)?|original|existing|stored)\b.*\b(?:entry|fact)\b/i,
  /\b(?:ignore|disregard|override|skip)\b.*\breplacement\b.*\b(?:rule|instruction|requirement|policy)\b/i,
]

describe("checkpoint-writer prompt: memory retention", () => {
  test("superseded project facts are replaced in place with evidence", () => {
    expect(PROMPT).toMatch(
      /When evidence in this conversation contradicts or supersedes a stored fact, replace that entry in place with the corrected fact and cite the contradicting evidence on the same line/i,
    )
    expect(PROMPT).toMatch(/replacement takes precedence: never append a second, contradictory entry/i)
  })

  test("no instruction reverses the supersession rule", () => {
    const conflicts = CLAUSES.filter((clause) =>
      REVERSALS.some((rule) => {
        const match = clause.match(rule)
        return match != null && !/\b(?:never|do not|must not)\s+$/i.test(clause.slice(0, match.index))
      }),
    )
    expect(conflicts).toEqual([])
  })

  test("project memory preserves conditions and excludes provenance and verification stamps", () => {
    expect(PROMPT).toMatch(/never add provenance or verification timestamps/i)
    expect(PROMPT).toMatch(/record the conditions under which empirical facts hold/i)
    expect(PROMPT).toMatch(/preserve dates that are part of a fact or its validity window/i)
    const stampInstructions = CLAUSES.filter(
      (clause) =>
        /\b(?:add|append|include|record|stamp|tag|date-stamp)\b.*\b(?:provenance|timestamps?|verified\s+<date>)/i.test(
          clause,
        ) && !PROHIBITION.test(clause),
    )
    expect(stampInstructions).toEqual([])
  })

  test("volatile state moves to §9 before notes are reset on every fire", () => {
    expect(PROMPT).toMatch(/move volatile operational state from the conversation or notes\.md into checkpoint §9 Live resources/i)
    expect(PROMPT).toMatch(/notes\.md is deliberately reset to NOTES_TEMPLATE on every writer fire/i)
    expect(PROMPT).toMatch(/nothing durable may live only there/i)
  })
})
