import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { truncateVerbatimUserMsg } from "../../src/session/checkpoint"
import * as Token from "../../src/util/token"

describe("util.token.estimate", () => {
  // Reference counts are from cl100k_base. Tolerances are absolute token errors.
  test.each([
    {
      name: "ASCII prose",
      input: "The default Mac terminal has rendering limitations. Please use iTerm2 or the VS Code terminal",
      reference: 18,
      tolerance: 2,
    },
    {
      name: "Cyrillic prose",
      input: "Стандартный терминал Mac имеет ограничения рендеринга. Используйте iTerm2 или терминал VS Code",
      reference: 43,
      tolerance: 5,
      oldError: 19,
    },
    {
      name: "TypeScript source",
      input: [
        'const match = trimmed.match(/^(\\d+(?:\\.\\d+)?)([KkMm]?)$/)',
        "if (!match) return undefined",
        'const scale = match[2] === "" ? 1 : match[2].toLowerCase() === "k" ? 1_000 : 1_000_000',
      ].join("\n"),
      reference: 67,
      tolerance: 7,
      oldError: 24,
    },
    {
      name: "JSON",
      input: '{"sent":false,"reason":"composer rejected the request"}',
      reference: 12,
      tolerance: 2,
    },
    { name: "emoji", input: "😀🚀", reference: 5, tolerance: 1 },
    {
      name: "SHA-256 digest",
      input: "d44a753e71377fa780308052a1e608477cadcefcdf1bbd2b061a9c4033efbca1",
      reference: 35,
      tolerance: 2, // Allow two letter runs to differ from the estimated pair merges.
    },
    {
      name: "Japanese greeting",
      input: "お誕生日おめでとう",
      reference: 9, // OpenAI Cookbook cl100k_base example.
      tolerance: 1, // Allow a single net split or merge across the nine characters.
    },
    {
      name: "identifier-dense TypeScript line",
      input:
        "const nextCheckpointBoundaryMessageID = contextWindowBudgetCalculator.resolveLatestCheckpointBoundaryMessageID(sessionCheckpointHistory.getMostRecentCompletedCheckpointMessage());",
      reference: 27,
      tolerance: 3, // Allow one subword or punctuation-boundary error per call.
    },
  ])("estimates $name within $tolerance tokens of the reference", ({ input, reference, tolerance, oldError }) => {
    const error = Math.abs(Token.estimate(input) - reference)
    expect(error).toBeLessThanOrEqual(tolerance)
    if (oldError != null) {
      const previousError = Math.abs(Math.round(input.length / 4) - reference)
      expect(previousError).toBe(oldError)
      expect(error).toBeLessThan(previousError)
    }
  })

  test("returns 0 for empty string", () => {
    expect(Token.estimate("")).toBe(0)
  })

  const attachment = Buffer.concat(
    Array.from({ length: 12 }, (_, i) => createHash("sha256").update("example attachment " + i).digest()),
  ).toString("base64")

  // Pin the signed error measured against cl100k_base for these inputs.
  test.each([
    { name: "512-character base64 attachment", input: attachment, reference: 366, measuredError: 0 },
    { name: "mixed Latin, Cyrillic, and CJK", input: "StatusГотово日本語OK: проверь路径.txt", reference: 15, measuredError: 2 },
  ])("records the cl100k_base error for $name", ({ input, reference, measuredError }) => {
    expect(Token.estimate(input) - reference).toBe(measuredError)
  })

  test("estimates a 2 MB mixed-alphanumeric run in under 450 ms", () => {
    const input = "a1".repeat(1_000_000)
    Token.estimate(input.slice(0, 1024))
    const start = performance.now()
    const tokens = Token.estimate(input)
    const elapsed = performance.now() - start
    expect(tokens).toBe(2_000_000)
    expect(elapsed).toBeLessThan(450)
  })
})

describe("checkpoint verbatim input budget", () => {
  test.each([
    { name: "Cyrillic", text: "Привет, мир! ".repeat(100), cap: 120 },
    { name: "denser edges", text: "😀".repeat(200) + "a".repeat(8000) + "🚀".repeat(200), cap: 120 },
  ])("fits $name and the elision marker within $cap tokens", ({ text, cap }) => {
    const result = truncateVerbatimUserMsg(text, cap, "msg_example")
    const [head, marker, tail] = result.split("\n")
    expect(Token.estimate(result)).toBeLessThanOrEqual(cap)
    expect(Token.estimate(head)).toBeLessThanOrEqual(Math.floor(cap * 0.6))
    expect(Token.estimate(tail)).toBeLessThanOrEqual(Math.floor(cap * 0.3))
    expect(Token.estimate(head)).toBeGreaterThanOrEqual(40)
    expect(Token.estimate(tail)).toBeGreaterThanOrEqual(20)
    expect(text.startsWith(head)).toBe(true)
    expect(text.endsWith(tail)).toBe(true)
    expect(head).not.toMatch(/[\uD800-\uDBFF]$/)
    expect(tail).not.toMatch(/^[\uDC00-\uDFFF]/)
    expect(marker).toContain("messageID=msg_example")
  })

  test("handles an empty input and a cap smaller than the marker", () => {
    expect(truncateVerbatimUserMsg("", 1, "msg_example")).toBe("")
    expect(Token.estimate(truncateVerbatimUserMsg("Привет, мир!", 1, "msg_example"))).toBeLessThanOrEqual(1)
  })
})
