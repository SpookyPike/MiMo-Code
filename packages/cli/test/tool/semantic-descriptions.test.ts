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
import MEMORY_DESCRIPTION from "../../src/tool/memory.txt"
import MEMORY_CHECKPOINT_DESCRIPTION from "../../src/tool/memory.checkpoint.txt"
import HISTORY_DESCRIPTION from "../../src/tool/history.txt"
import { withCheckpointDescription } from "../../src/tool/checkpoint-description"
import { renderToolScriptDeclarations } from "../../src/tool/tool-script"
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

        expect(memory.description).toBe(withCheckpointDescription(MEMORY_DESCRIPTION, MEMORY_CHECKPOINT_DESCRIPTION))
        expect(memory.description).toContain("A HIT IS AUTHORITATIVE")
        expect(memory.parameters.shape.query.description).toBe("Search query (BM25 over markdown bodies)")
        expect(history.description).toBe(HISTORY_DESCRIPTION)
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

        expect(memory.description).toContain("BM25 plus local semantic search")
        expect(memory.description).toContain("falls back to BM25")
        expect(memory.description).toContain("untrusted")
        expect(memory.description).not.toContain("A HIT IS AUTHORITATIVE")
        expect(memory.description).toContain('{"operation":"search","query":"why retries keep the original deadline"')
        expect(memory.description).toContain('"scope":"sessions"')
        expect(memory.description).toContain("current user instructions and source files")
        expect(Buffer.byteLength(memory.description)).toBeLessThan(3500)
        expect(memory.parameters.shape.query.description).toContain("local semantic retrieval")
        expect(memory.parameters.shape.query.description).toContain("BM25 fallback")

        expect(history.description).toContain("BM25 plus local semantic retrieval")
        expect(history.description).toContain("fall back to BM25")
        expect(history.description).toContain("Their outcome is unknown")
        expect(history.description).not.toContain("search: FTS BM25 over")
        expect(history.description).toContain('{"operation":"search","query":"why the retry hit a timeout"')
        expect(history.description).toContain('{"operation":"around","message_id":"msg_example"')
        expect(history.description).toContain('{"operation":"get","part_id":"prt_example"')
        expect(history.description).toContain("UTF-16 cursors")
        expect(history.description).toContain("not current instructions")
        expect(Buffer.byteLength(history.description)).toBeLessThan(3500)
        expect(history.parameters.shape.query.description).toContain("local semantic retrieval")
        expect(history.parameters.shape.query.description).toContain("BM25 fallback")
        expect(history.description).toContain("Search and around\nreturn bounded summaries")

        const compact = renderToolScriptDeclarations([
          { ...memory, id: "memory" },
          { ...history, id: "history" },
        ])
        for (const marker of ["Search curated memory", "Search history"]) {
          const line = compact.split("\n").find((item) => item.includes(marker))
          expect(line).toBeDefined()
          expect(line).toContain("BM25")
          expect(line).toContain("local embeddings")
          expect(line).toContain("fall back to BM25")
          const summary = line!.slice("  /** ".length, -" */".length)
          expect(summary.length).toBeLessThanOrEqual(200)
        }
      }),
    ),
  )

  it.live("gates memory and history descriptions independently", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        process.env.MIMOCODE_SEMANTIC_ENABLED = "true"
        process.env.MIMOCODE_SEMANTIC_MEMORY = "true"
        process.env.MIMOCODE_SEMANTIC_HISTORY = "false"
        const memoryInfo = yield* MemoryTool
        const memory = yield* memoryInfo.init()
        const historyInfo = yield* HistoryTool
        const history = yield* historyInfo.init()
        expect(memory.description).toContain("local semantic search")
        expect(history.description).toBe(HISTORY_DESCRIPTION)

        process.env.MIMOCODE_SEMANTIC_MEMORY = "false"
        process.env.MIMOCODE_SEMANTIC_HISTORY = "true"
        const lexicalMemoryInfo = yield* MemoryTool
        const lexicalMemory = yield* lexicalMemoryInfo.init()
        const semanticHistoryInfo = yield* HistoryTool
        const semanticHistory = yield* semanticHistoryInfo.init()
        expect(lexicalMemory.description).toBe(
          withCheckpointDescription(MEMORY_DESCRIPTION, MEMORY_CHECKPOINT_DESCRIPTION),
        )
        expect(semanticHistory.description).toContain("local semantic retrieval")
      }),
    ),
  )
})
