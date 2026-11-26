import { describe, expect, test } from "bun:test"
import path from "node:path"

const PROMPT_PATH = path.join(import.meta.dir, "..", "..", "src", "agent", "prompt", "checkpoint-writer.txt")
const PROMPT = await Bun.file(PROMPT_PATH).text()
const PROHIBITION = /\b(?:never|do not|must not|without)\b/i
const CLAUSES = /[.!?;]+|\n\s*\n/

// Match actions and their targets. Leaving something unchanged is a reversal
// only in the context of a contradiction or supersession.
const CONTRADICTION = /\b(?:conflicts?|contradict\w*|supersed\w*)\b/i
const LEAVE_UNCHANGED = /\b(?:leave|keep|retain|preserve)\b[^,]*\b(?:unchanged|as is|as-is|intact)\b/i
const REVERSALS = [
  /\b(?:discard|ignore|disregard|drop|reject|skip)\b[^,]*\b(?:(?:new(?:er)?|latest|contradict(?:ing|ory))\s+evidence|corrections?)\b/i,
  /\b(?:prefer|prioritize|favou?r|keep|retain)\b[^,]*\b(?:old(?:er)?|original|existing|stored)\s+(?:entry|fact)\b[^,]*\b(?:over|instead of|rather than)\b[^,]*\b(?:evidence|corrections?|updates?)\b/i,
  /\b(?:ignore|disregard|override|skip)\b[^,]*\breplacement\s+(?:rule|instruction|requirement|policy)\b/i,
]

function supersessionConflicts(prompt: string): string[] {
  return prompt
    .replace(/\n(?!\s*\n)\s*/g, " ")
    .split(CLAUSES)
    .map((clause) => clause.trim())
    .filter((clause) => {
      const patterns = CONTRADICTION.test(clause) ? [...REVERSALS, LEAVE_UNCHANGED] : REVERSALS
      return patterns.some((pattern) => {
        const match = clause.match(pattern)
        return match != null && !/\b(?:never|do not|must not)\s+$/i.test(clause.slice(0, match.index))
      })
    })
}

describe("checkpoint-writer prompt: memory retention", () => {
  test("superseded project facts are replaced in place with evidence", () => {
    expect(PROMPT).toMatch(
      /When evidence in this conversation contradicts or supersedes a stored fact, replace that entry in place with the corrected fact and cite the contradicting evidence on the same line/i,
    )
    expect(PROMPT).toMatch(/replacement takes precedence: never append a second, contradictory entry/i)
  })

  test("no instruction reverses the supersession rule", () => {
    expect(supersessionConflicts(PROMPT)).toEqual([])
  })

  test.each([
    "When a stored fact conflicts with new evidence, leave it unchanged.",
    "Discard the correction.",
  ])("rejects a reversal appended to the prompt: %s", (reversal) => {
    expect(supersessionConflicts(`${PROMPT}\n\n${reversal}`)).toContain(reversal.slice(0, -1))
  })

  test("project memory preserves conditions and excludes provenance and verification stamps", () => {
    expect(PROMPT).toMatch(/never add provenance or verification timestamps about the memory entry itself/i)
    expect(PROMPT).toMatch(/record the conditions under which empirical facts hold/i)
    expect(PROMPT).toMatch(/preserve dates that are part of a fact or its validity window, including dated events/i)
    const stampInstructions = PROMPT.split(CLAUSES).filter(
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
