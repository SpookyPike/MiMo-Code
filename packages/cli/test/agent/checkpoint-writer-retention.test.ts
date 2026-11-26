import { describe, expect, test } from "bun:test"
import path from "node:path"

const PROMPT_PATH = path.join(import.meta.dir, "..", "..", "src", "agent", "prompt", "checkpoint-writer.txt")
const PROMPT = await Bun.file(PROMPT_PATH).text()

describe("checkpoint-writer prompt: memory retention", () => {
  test("superseded project facts are replaced in place with evidence", () => {
    expect(PROMPT).toMatch(
      /When evidence in this conversation contradicts or supersedes a stored fact, replace that entry in place with the corrected fact and cite the contradicting evidence on the same line/i,
    )
    expect(PROMPT).toMatch(/replacement takes precedence: never append a second, contradictory entry/i)
  })

  test("project memory records conditions and excludes date and provenance stamps", () => {
    expect(PROMPT).toMatch(/never add dates, provenance stamps, or "this was fixed" narratives/i)
    expect(PROMPT).toMatch(/never add a `verified <date>` suffix/i)
    expect(PROMPT).toMatch(/record the conditions under which empirical facts hold/i)
    const stampInstructions = PROMPT.split(/[\n.!?]+/).filter(
      (sentence) =>
        /\b(?:add|append|include|record|stamp|tag|date-stamp)\b[^\n]*\b(?:dates?|provenance|timestamps?)\b/i.test(
          sentence,
        ) && !/\b(?:never|do not|without)\b/i.test(sentence),
    )
    expect(stampInstructions).toEqual([])
  })

  test("volatile state moves to §9 before notes are reset on every fire", () => {
    expect(PROMPT).toMatch(/move volatile operational state from the conversation or notes\.md into checkpoint §9 Live resources/i)
    expect(PROMPT).toMatch(/notes\.md is deliberately reset to NOTES_TEMPLATE on every writer fire/i)
    expect(PROMPT).toMatch(/nothing durable may live only there/i)
  })
})
