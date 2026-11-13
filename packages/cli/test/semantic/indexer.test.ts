import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { args, chunks, contained, enabled, MAX_TARGETS, memoryRoot, memorySource, plan, type Job } from "../../src/semantic/indexer"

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
  const job = (source: string, drop: boolean, seq: number, corpus: "memory" | "traj" = "traj"): Job => ({
    corpus,
    source,
    drop,
    seq,
  })

  test("coalesces per corpus and lets the newest write win", () => {
    const plans = plan([
      job("part-a", false, 1),
      job("part-b", true, 2),
      job("part-a", false, 3),
      job("/tmp/example/note.md", false, 4, "memory"),
    ])
    const traj = plans.find((item) => item.corpus === "traj")
    expect([...(traj?.sources ?? [])]).toEqual(["part-a"])
    expect([...(traj?.drops ?? [])]).toEqual(["part-b"])
    const memory = plans.find((item) => item.corpus === "memory")
    expect([...(memory?.sources ?? [])]).toEqual(["/tmp/example/note.md"])
  })

  test("a retried stale job cannot override a newer write", () => {
    const [traj] = plan([
      job("part-a", false, 2),
      job("part-a", true, 1),
    ])
    expect([...(traj?.sources ?? [])]).toEqual(["part-a"])
    expect([...(traj?.drops ?? [])]).toEqual([])
  })

  test("a re-added source is not also dropped", () => {
    const [traj] = plan([job("part-a", true, 1), job("part-a", false, 2)])
    expect([...(traj?.sources ?? [])]).toEqual(["part-a"])
    expect([...(traj?.drops ?? [])]).toEqual([])
  })

  test("emits targeted flags and splits work into bounded chunks", () => {
    expect(args({ corpus: "memory", sources: new Set(), drops: new Set() })).toEqual([])
    expect(args({ corpus: "memory", sources: new Set(["/tmp/example/a.md"]), drops: new Set(["/tmp/example/b.md"]) })).toEqual([
      "update",
      "memory",
      "--source",
      "/tmp/example/a.md",
      "--drop",
      "/tmp/example/b.md",
    ])

    const batch = Array.from({ length: MAX_TARGETS + 1 }, (_, index) => job(`/tmp/example/${index}.md`, false, index))
    const split = chunks(batch)
    expect(split).toHaveLength(2)
    expect(split[0]).toHaveLength(MAX_TARGETS)
    expect(split[1]).toEqual([batch[MAX_TARGETS]!])
  })
})

describe("semantic indexer memory scope", () => {
  test("containment compares real paths and rejects unresolvable ones", async () => {
    const root = await mkdtemp(join(tmpdir(), "semantic-scope-"))
    const outside = await mkdtemp(join(tmpdir(), "semantic-outside-"))
    try {
      const inside = join(root, "projects", "example", "MEMORY.md")
      const outsideFile = join(outside, "secret.md")
      await mkdir(join(root, "projects", "example"), { recursive: true })
      await mkdir(join(root, "link"), { recursive: true })
      await writeFile(inside, "# inside")
      await writeFile(outsideFile, "# outside")
      await symlink(outsideFile, join(root, "link", "note.md"))

      expect(contained(root, inside)).toBe(true)
      expect(contained(root, join(root, "link", "note.md"))).toBe(false)
      expect(contained(root, join(root, "missing.md"))).toBe(false)
      expect(contained(root, join(root, "notes.txt"))).toBe(false)
      expect(contained(join(root, "projects"), inside)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  test("the memory source keeps the lexical path and rejects other files", () => {
    expect(memorySource(join(memoryRoot(), "notes.txt"))).toBeUndefined()
    expect(memorySource("/tmp/example/note.md")).toBeUndefined()
  })
})
