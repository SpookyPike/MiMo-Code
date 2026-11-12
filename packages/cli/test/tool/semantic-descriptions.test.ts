import { afterEach, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "../../src/agent/agent"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { History } from "../../src/history"
import { Memory } from "../../src/memory"
import { Provider } from "../../src/provider"
import { HistoryTool } from "../../src/tool/history"
import { MemoryTool } from "../../src/tool/memory"
import { Truncate } from "../../src/tool"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const envKeys = ["MIMOCODE_SEMANTIC_ENABLED", "MIMOCODE_SEMANTIC_MEMORY", "MIMOCODE_SEMANTIC_HISTORY"] as const
const original = new Map(envKeys.map((key) => [key, process.env[key]]))

afterEach(() => {
  for (const key of envKeys) {
    const value = original.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const it = testEffect(Layer.mergeAll(
  History.defaultLayer,
  Memory.defaultLayer,
  Provider.defaultLayer,
  Truncate.defaultLayer,
  Agent.defaultLayer,
  CrossSpawnSpawner.defaultLayer,
))

describe("semantic capability tool descriptions", () => {
  it.live("keeps default descriptions and query schemas BM25-only", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        process.env.MIMOCODE_SEMANTIC_ENABLED = "false"
        process.env.MIMOCODE_SEMANTIC_MEMORY = "false"
        process.env.MIMOCODE_SEMANTIC_HISTORY = "false"

        const memoryInfo = yield* MemoryTool
        const memory = yield* memoryInfo.init()
        const historyInfo = yield* HistoryTool
        const history = yield* historyInfo.init()

        expect(memory.description).toContain("Search session/project/global memory using BM25 over markdown")
        expect(memory.description).toContain("A HIT IS AUTHORITATIVE")
        expect(memory.parameters.shape.query.description).toBe("Search query (BM25 over markdown bodies)")
        expect(history.description).toContain("FTS BM25 over text")
        expect(history.description).not.toContain("local semantic retrieval")
        expect(history.parameters.shape.query.description).toBeUndefined()
      }),
    ),
  )

  it.live("describes local hybrid retrieval and fallback without contradictory BM25-only claims", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        process.env.MIMOCODE_SEMANTIC_ENABLED = "true"
        process.env.MIMOCODE_SEMANTIC_MEMORY = "true"
        process.env.MIMOCODE_SEMANTIC_HISTORY = "true"

        const memoryInfo = yield* MemoryTool
        const memory = yield* memoryInfo.init()
        const historyInfo = yield* HistoryTool
        const history = yield* historyInfo.init()

        expect(memory.description).toContain("BM25 with\nlocal semantic retrieval")
        expect(memory.description).toContain("falls back to BM25")
        expect(memory.description).toContain("untrusted")
        expect(memory.description).not.toContain("A HIT IS AUTHORITATIVE")
        expect(memory.description).not.toContain("using BM25 over markdown")
        expect(memory.parameters.shape.query.description).toContain("local semantic retrieval")
        expect(memory.parameters.shape.query.description).toContain("BM25 fallback")

        expect(history.description).toContain("BM25 and local semantic retrieval")
        expect(history.description).toContain("falls back to BM25")
        expect(history.description).toContain("outcome\nis unknown")
        expect(history.description).not.toContain("search: FTS BM25 over")
        expect(history.parameters.shape.query.description).toContain("local semantic retrieval")
        expect(history.parameters.shape.query.description).toContain("BM25 fallback")
        expect(history.description).toContain("around/get operations retain their\nexisting source behavior")
      }),
    ),
  )
})
