import { describe, test, expect } from "bun:test"
import { readBudgeted, readBudgetedSectionAware } from "../../src/session/budgeted-read"
import * as Token from "../../src/util/token"
import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"

test.skipIf(!Bun.which("sh") || !Bun.which("tail")).each([
  { name: "plain", read: readBudgeted },
  { name: "section-aware without headings", read: readBudgetedSectionAware },
])("$name reader can recover the exact omitted bytes of a long line", async ({ read }) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "budgeted-example-"))
  try {
    const file = path.join(dir, "example's long line.md")
    const content = "я".repeat(10_000)
    await fs.writeFile(file, "\uFEFF" + content)
    const result = await read(file, 3000)
    expect(result?.truncated).toBe(true)
    const [prefix] = result!.text.split("\n\n")
    expect(prefix.length).toBeGreaterThan(2000)
    expect(prefix.length).toBeLessThan(content.length)
    const command = result!.text.match(/`(tail -c \+\d+ < [^`]+)`/)?.[1]
    expect(command).toBeDefined()
    const recovery = Bun.spawnSync(["sh", "-c", command!])
    expect(recovery.exitCode).toBe(0)
    expect(prefix + recovery.stdout.toString("utf8")).toBe(content)
    expect(Token.estimate(result!.text)).toBeLessThanOrEqual(3000)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test.each([
  { name: "plain", read: readBudgeted, header: "" },
  { name: "section-aware", read: readBudgetedSectionAware, header: "## Dense section\n" },
])("$name reader fits a dense prefix and its warning within the budget", async ({ read, header }) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "budgeted-example-"))
  try {
    const file = path.join(dir, "example.md")
    await fs.writeFile(file, header + " x".repeat(5000) + "a".repeat(100_000))
    const result = await read(file, 2000)
    expect(result?.truncated).toBe(true)
    expect(result?.text).toContain("Truncated at ~2000 tokens")
    expect(result?.text).toContain(" x".repeat(1000))
    if (!header) expect(result?.text).toContain("tail -c +")
    expect(Token.estimate(result!.text)).toBeLessThanOrEqual(2000)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe("readBudgeted", () => {
  const tmpDir = os.tmpdir()

  test("returns full content when under budget", async () => {
    const file = path.join(tmpDir, "budgeted-test-small.md")
    await fs.writeFile(file, "short content")
    const result = await readBudgeted(file, 1000)
    expect(result?.truncated).toBe(false)
    expect(result?.text).toBe("short content")
  })

  test("truncates with a byte-range hint when over budget", async () => {
    const file = path.join(tmpDir, "budgeted-test-large.md")
    await fs.writeFile(file, "word ".repeat(5000)) // ~5000 tokens
    const result = await readBudgeted(file, 100)
    expect(result?.truncated).toBe(true)
    expect(result?.text).toContain("Truncated at ~100 tokens")
    expect(result?.text).toContain("tail -c +")
  })

  test("returns undefined for missing file", async () => {
    const result = await readBudgeted("/tmp/nonexistent-xyz.md", 1000)
    expect(result).toBeUndefined()
  })
})

describe("readBudgetedSectionAware", () => {
  const tmpDir = os.tmpdir()

  test("preserves all section headers when content truncated", async () => {
    const file = path.join(tmpDir, "section-aware.md")
    const content = `# Title
## §1 Active intent
_instruction_

${"x ".repeat(2000)}

## §2 Next action
_instruction_

short
`
    await fs.writeFile(file, content)
    const result = await readBudgetedSectionAware(file, 100)
    expect(result?.text).toContain("## §1 Active intent")
    expect(result?.text).toContain("## §2 Next action")
    expect(result?.text).toContain("_instruction_")
  })

  test("preserves spillover index lines (- See ...md) even when truncated", async () => {
    const file = path.join(tmpDir, "spill-aware.md")
    const content = `# Title
## §7 Discovered knowledge
_instruction_

${"y ".repeat(3000)}
- See checkpoint-lexer.md (15 items) — Position type, Token shape

## §9 Live resources
_instruction_
short
`
    await fs.writeFile(file, content)
    const result = await readBudgetedSectionAware(file, 100)
    expect(result?.text).toContain("- See checkpoint-lexer.md")
  })

  test("bounds the structure and warning when headers alone exceed the budget", async () => {
    const file = path.join(tmpDir, "section-aware-large-structure.md")
    await fs.writeFile(file, "## Header\n_instruction_\nBody\n".repeat(100))
    const result = await readBudgetedSectionAware(file, 80)
    expect(result?.text).toContain("Only structure shown")
    expect(Token.estimate(result!.text)).toBeLessThanOrEqual(80)
  })

  test("honors a budget too small for the full warning", async () => {
    const file = path.join(tmpDir, "section-aware-small-budget.md")
    await fs.writeFile(file, "## Header\nBody")
    for (const read of [readBudgeted, readBudgetedSectionAware]) {
      const result = await read(file, 1)
      expect(result?.truncated).toBe(true)
      expect(Token.estimate(result!.text)).toBeLessThanOrEqual(1)
    }
  })
})
