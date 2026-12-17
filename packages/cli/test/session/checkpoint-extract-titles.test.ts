import { describe, test, expect } from "bun:test"
import { extractTitlesFromLearning, validateLearning } from "../../src/session/checkpoint-validator"

describe("extractTitlesFromLearning", () => {
  test("finds `### Discovered` inside §7 anywhere in the document", () => {
    const body = `Topic: full checkpoint layout

## §1 Active intent
Topic: full checkpoint layout

(none yet)

## §5 Current work
some body

## §7 Discovered knowledge (cross-task)
_instr_

### Discovered
- found inside section seven
  Why: because
  How to apply: here

### Dead ends
(none)

## §9 Live resources
### Execution context
(none)

### Live resources
(none)

### Session metadata
(none)
`
    expect(extractTitlesFromLearning(body)).toEqual(["found inside section seven"])
    const violations = validateLearning(
      body,
      "checkpoint.md",
      new Map([["found inside section seven", "- found inside section seven\n  Why: different\n  How to apply: different"]]),
    )
    expect(violations).toContainEqual(expect.objectContaining({ rule: "discovered-duplicate-title" }))
  })

  test("the Discovered capture stops at the next `##` heading", () => {
    const body = `## §7 Discovered knowledge (cross-task)

### Discovered
- inside section seven
  Why: a
  How to apply: b

## §8 Errors and fixes

### Notes
- outside section seven
`
    expect(extractTitlesFromLearning(body)).toEqual(["inside section seven"])
  })

  test("returns titles from a body that opens with `### Discovered` (legacy shape)", () => {
    const body = `### Discovered

- title one
  Why: ...
  How to apply: ...

- title two
  Why: ...

### Dead ends
`
    expect(extractTitlesFromLearning(body)).toEqual(["title one", "title two"])
  })

  test("returns titles when the file opens with a Topic line (new shape)", () => {
    const body = `Topic: parser left-recursion needs precedence climbing

### Discovered

- title one
  Why: ...

- title two

### Dead ends
`
    expect(extractTitlesFromLearning(body)).toEqual(["title one", "title two"])
  })

  test("tolerates extra blank lines between Topic and Discovered", () => {
    const body = `Topic: foo


### Discovered

- only title
`
    expect(extractTitlesFromLearning(body)).toEqual(["only title"])
  })

  test("returns [] when there is no Discovered section", () => {
    const body = `Topic: foo

### Dead ends
- failed approach
`
    expect(extractTitlesFromLearning(body)).toEqual([])
  })

  test("returns [] for empty body", () => {
    expect(extractTitlesFromLearning("")).toEqual([])
  })
})
