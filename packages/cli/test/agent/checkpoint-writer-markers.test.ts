import { describe, expect, test } from "bun:test"
import path from "path"

const PROMPT = await Bun.file(
  path.join(import.meta.dir, "..", "..", "src", "agent", "prompt", "checkpoint-writer.txt"),
).text()

// The validator rejects a checkpoint missing these markers (topic-missing and
// subsection-missing in checkpoint-validator.ts), so the writer prompt must name
// every one of them. Without that the writer only learns them from a failed
// validation reflection — a corrective round it may not get.
describe("checkpoint-writer prompt: required validation markers", () => {
  test("names the Topic line and every required ### sub-section", () => {
    expect(PROMPT).toContain("REQUIRED MARKERS")
    expect(PROMPT).toContain("Topic:")
    for (const marker of [
      "### Discovered",
      "### Dead ends",
      "### Execution context",
      "### Live resources",
      "### Session metadata",
    ]) {
      expect(PROMPT).toContain(marker)
    }
  })
})
