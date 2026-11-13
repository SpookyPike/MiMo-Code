import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { args, enabled, MAX_TARGETS, memoryRoot, memorySource, plan } from "../../src/semantic/indexer"

const keys = ["MIMOCODE_SEMANTIC_ENABLED", "MIMOCODE_SEMANTIC_INDEX", "MIMOCODE_SEMINDEX_UPDATER"] as const
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]))

afterEach(() => {
  for (const key of keys) {
    if (original[key] === undefined) delete process.env[key]
    else process.env[key] = original[key]
  }
})

describe("semantic indexer gate", () => {
  test("requires the master gate, its own gate, and an updater", () => {
    delete process.env.MIMOCODE_SEMANTIC_ENABLED
    delete process.env.MIMOCODE_SEMANTIC_INDEX
    delete process.env.MIMOCODE_SEMINDEX_UPDATER
    expect(enabled()).toBe(false)
    process.env.MIMOCODE_SEMANTIC_ENABLED = "true"
    process.env.MIMOCODE_SEMANTIC_INDEX = "true"
    expect(enabled()).toBe(false)
    process.env.MIMOCODE_SEMINDEX_UPDATER = "/tmp/example/semindex.py"
    expect(enabled()).toBe(true)
    process.env.MIMOCODE_SEMANTIC_INDEX = "false"
    expect(enabled()).toBe(false)
  })
})

describe("semantic indexer planning", () => {
  test("coalesces per corpus and lets the last write win", () => {
    const plans = plan([
      { corpus: "traj", source: "part-a", drop: false },
      { corpus: "traj", source: "part-b", drop: true },
      { corpus: "traj", source: "part-a", drop: false },
      { corpus: "memory", source: "/tmp/example/note.md", drop: false },
    ])
    const traj = plans.find((item) => item.corpus === "traj")
    expect([...(traj?.sources ?? [])]).toEqual(["part-a"])
    expect([...(traj?.drops ?? [])]).toEqual(["part-b"])
    const memory = plans.find((item) => item.corpus === "memory")
    expect([...(memory?.sources ?? [])]).toEqual(["/tmp/example/note.md"])
  })

  test("a re-added source is not also dropped", () => {
    const [traj] = plan([
      { corpus: "traj", source: "part-a", drop: true },
      { corpus: "traj", source: "part-a", drop: false },
    ])
    expect([...(traj?.sources ?? [])]).toEqual(["part-a"])
    expect([...(traj?.drops ?? [])]).toEqual([])
  })

  test("emits targeted flags and falls back to a full reconcile past the bound", () => {
    expect(args({ corpus: "memory", sources: new Set(), drops: new Set() })).toEqual([])
    expect(args({ corpus: "memory", sources: new Set(["/tmp/example/a.md"]), drops: new Set(["/tmp/example/b.md"]) })).toEqual([
      "update",
      "memory",
      "--source",
      "/tmp/example/a.md",
      "--drop",
      "/tmp/example/b.md",
    ])
    const sources = new Set(Array.from({ length: MAX_TARGETS + 1 }, (_, index) => `/tmp/example/${index}.md`))
    expect(args({ corpus: "traj", sources, drops: new Set() })).toEqual(["update", "traj"])
  })
})

describe("semantic indexer memory scope", () => {
  test("accepts only markdown files under the memory root", () => {
    const root = memoryRoot()
    expect(memorySource(join(root, "projects", "example", "MEMORY.md"))).toBe(join(root, "projects", "example", "MEMORY.md"))
    expect(memorySource(join(root, "notes.txt"))).toBeUndefined()
    expect(memorySource(join(root + "-elsewhere", "note.md"))).toBeUndefined()
    expect(memorySource("/tmp/example/note.md")).toBeUndefined()
  })
})