import { expect, test } from "bun:test"
import { contextUsage, formatContextUsage } from "../../src/cli/cmd/debug/context"
import { ModelID, ProviderID } from "../../src/provider/schema"

const model = {
  providerID: ProviderID.make("test"),
  id: ModelID.make("model"),
  limit: { context: 1_000_000, output: 32_000 },
}
const usage = {
  input: 2_189,
  output: 700,
  reasoning: 112,
  cache: { read: 38_912, write: 102 },
}

test("reports the provider request and remaining room before compaction", () => {
  const result = contextUsage({ cfg: {}, model, usage })
  expect(result).toEqual({
    window: 1_000_000,
    effective: 1_000_000,
    trigger: 900_000,
    last: { input: 41_203, cached: 38_912, output: 812, used: 42_015, remaining: 857_985 },
  })
  expect(formatContextUsage(result, "unavailable")).toEqual([
    "window              1,000,000",
    "effective           1,000,000",
    "compaction trigger  900,000",
    "last request        input 41,203 / cached 38,912 / output 812   (used 42,015 / remaining before compaction 857,985)",
  ])
})

test("honors the configured budget and provider total", () => {
  const result = contextUsage({
    cfg: { compaction: { max_context: "50%" } },
    model: { ...model, limit: { ...model.limit, input: 800_000 } },
    usage: { ...usage, total: 43_000 },
  })
  expect(result.window).toBe(800_000)
  expect(result.effective).toBe(400_000)
  expect(result.trigger).toBe(360_000)
  expect(result.last?.used).toBe(43_000)
  expect(result.last?.remaining).toBe(317_000)
})

test("preserves known limits and explains unknown limits when usage is absent", () => {
  expect(contextUsage({ cfg: {}, model })).toEqual({
    window: 1_000_000,
    effective: 1_000_000,
    trigger: 900_000,
    last: undefined,
  })
  expect(formatContextUsage(contextUsage({ cfg: {} }), "unavailable (no session)")).toEqual([
    "window              unavailable (model limit unknown)",
    "effective           unavailable (model limit unknown)",
    "compaction trigger  unavailable (model limit unknown)",
    "last request        unavailable (no session)",
  ])
})
