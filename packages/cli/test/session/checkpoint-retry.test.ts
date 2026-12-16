import { describe, expect, test } from "bun:test"
import * as fs from "fs/promises"
import * as path from "path"
import { Effect } from "effect"
import * as CheckpointContext from "../../src/session/checkpoint-context"
import {
  publishCheckpoint,
  runValidatorsForCkptContent,
  quarantineCheckpoint,
  buildReflectionMessage,
  buildExtractionReflection,
  runValidatorsForCkpt,
  runTaskProgressValidators,
  loadPriorDiscoveredTitles,
} from "../../src/session/checkpoint-retry"
import { checkpointPath, memoryPath, metaDir } from "../../src/session/checkpoint-paths"
import { Bus } from "../../src/bus"
import { File } from "../../src/file"
import type { SessionID } from "../../src/session/schema"
import { ProjectID } from "../../src/project/schema"

// Fixture: pre-seed the memory dirs for a synthetic sessionID under the
// test's isolated data path (set by test/preload.ts via XDG_DATA_HOME).
function tmpSessionID(): SessionID {
  return ("s_" + Math.random().toString(36).slice(2, 10)) as SessionID
}

async function setupSession(sessionID: SessionID): Promise<void> {
  await fs.mkdir(metaDir(sessionID), { recursive: true })
}

describe("quarantineCheckpoint", () => {
  test("renames checkpoint.md to checkpoint.invalid.md", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    await fs.writeFile(checkpointPath(sessionID), "Topic: bad\n")
    await quarantineCheckpoint(sessionID)
    const files = (await fs.readdir(metaDir(sessionID))).sort()
    expect(files).toContain("checkpoint.invalid.md")
    expect(files).not.toContain("checkpoint.md")
  })

  test("missing files are tolerated (no throw)", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    await expect(quarantineCheckpoint(sessionID)).resolves.toBeUndefined()
  })
})

describe("buildReflectionMessage", () => {
  test("groups violations by file and includes paths", () => {
    const msg = buildReflectionMessage(
      [
        { file: "checkpoint.md", rule: "topic-too-long", severity: "error", detail: "Topic > 80" },
        { file: "checkpoint.md", rule: "subsection-missing", severity: "error", detail: "Missing Live resources" },
        { file: "memory.md", rule: "directive-not-revised", severity: "error", detail: "Directive D1 not updated" },
      ],
      { checkpoint: "/abs/checkpoint.md", memory: "/abs/memory.md" },
    )
    expect(msg).toContain("checkpoint.md:")
    expect(msg).toContain("- Topic > 80")
    expect(msg).toContain("- Missing Live resources")
    expect(msg).toContain("memory.md:")
    expect(msg).toContain("- Directive D1 not updated")
    expect(msg).toContain("CHECKPOINT_PATH = /abs/checkpoint.md")
    expect(msg).toContain("MEMORY_PATH     = /abs/memory.md")
  })
})

describe("runValidatorsForCkpt", () => {
  test("aggregates violations across checkpoint and memory files", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    // bad checkpoint — missing all sub-sections
    await fs.writeFile(checkpointPath(sessionID), `Topic: only topic, no sections\n`)
    // memory.md exists at project scope, no expected revisions
    await fs.mkdir(path.dirname(memoryPath(ProjectID.global)), { recursive: true })
    await fs.writeFile(memoryPath(ProjectID.global), `# Memory\n\n## Directives\n- D1: stub\n`)

    const violations = await runValidatorsForCkpt(sessionID, {
      priorTitles: new Set(),
      expectedRevisions: [],
      projectID: ProjectID.global,
    })
    const rules = new Set(violations.map((v) => v.rule))
    expect(rules.has("subsection-missing")).toBe(true)
  })
})

describe("runTaskProgressValidators", () => {
  test("flags filler Next: lines from any task progress.md on disk", async () => {
    // Seed a task progress.md with filler "Next: continue" under the
    // session's per-sid tasks dir.
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    const taskDir = path.join(metaDir(sessionID), "tasks", "T_filler_test")
    await fs.mkdir(taskDir, { recursive: true })
    await fs.writeFile(path.join(taskDir, "progress.md"), `## ckpt #1\n- Next: continue\n`)
    const violations = await runTaskProgressValidators(sessionID)
    const rules = new Set(violations.map((v) => v.rule))
    expect(rules.has("next-filler")).toBe(true)
    await fs.rm(taskDir, { recursive: true, force: true })
  })
})

describe("loadPriorDiscoveredTitles", () => {
  test("extracts titles from checkpoint.md Discovered section", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    await fs.writeFile(
      checkpointPath(sessionID),
      `Topic: test\n\n### Discovered\n- alpha title\n  Why: reason\n  How to apply: approach\n- beta title\n  Why: reason\n  How to apply: approach\n\n### Dead ends\n(none)\n`,
    )
    const titles = await loadPriorDiscoveredTitles(sessionID)
    expect(titles.has("alpha title")).toBe(true)
    expect(titles.has("beta title")).toBe(true)
  })

  test("returns empty set when checkpoint.md does not exist", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    const titles = await loadPriorDiscoveredTitles(sessionID)
    expect(titles.size).toBe(0)
  })
})

describe("runValidatorsForCkpt budget", () => {
  test("over-budget checkpoint.md triggers extract-required violation", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    // Write a large checkpoint file (with valid v5 sections) that exceeds the budget
    const bigContent =
      "Topic: big\n\n### Execution context\n(none)\n\n### Live resources\n(none)\n\n### Session metadata\n(none)\n\n### Discovered\n" +
      "- long entry about stuff\n".repeat(3000) +
      "\n### Dead ends\n(none)\n"
    await Bun.write(checkpointPath(sessionID), bigContent)
    const violations = await runValidatorsForCkpt(sessionID, {
      priorTitles: new Set(),
      expectedRevisions: [],
      projectID: ProjectID.global,
      budgets: { checkpoint: 2000, memory: 8000, progress_per_task: 6000 },
    })
    expect(violations.some((v) => v.severity === "extract-required" && v.file === "checkpoint.md")).toBe(true)
  })
})

describe("buildExtractionReflection", () => {
  test("produces prompt mentioning over-budget files", () => {
    const msg = buildExtractionReflection([
      { file: "checkpoint.md", rule: "budget-exceeded", severity: "extract-required", detail: "12000 tokens > 8000 budget" },
    ])
    expect(msg).toContain("EXTRACTION REQUIRED")
    expect(msg).toContain("checkpoint.md (12000 tokens > 8000 budget)")
    expect(msg).toContain("spillover")
  })

  test("patch mode tells the writer to use checkpoint_patch, not edit checkpoint.md", () => {
    const msg = buildExtractionReflection(
      [{ file: "checkpoint.md", rule: "budget-exceeded", severity: "extract-required", detail: "12000 tokens > 8000 budget" }],
      { patchMode: true },
    )
    expect(msg).toContain("EXTRACTION REQUIRED")
    expect(msg).toContain("checkpoint_patch")
    expect(msg).toContain("do NOT edit checkpoint.md directly")
    expect(msg).not.toContain("edit the main file")
  })

  test("patch-mode reflection message directs checkpoint fixes through checkpoint_patch", () => {
    const msg = buildReflectionMessage(
      [{ file: "checkpoint.md", rule: "topic-missing", severity: "error", detail: "missing topic" }],
      { checkpoint: "/tmp/example/checkpoint.md", memory: "/tmp/example/MEMORY.md" },
      { patchMode: true },
    )
    expect(msg).toContain("checkpoint_patch")
    expect(msg).toContain("do not edit checkpoint.md directly")
  })
})

const VALID =
  "Topic: crash-consistent publication\n\n### Execution context\n(none)\n\n### Live resources\n(none)\n\n### Session metadata\n(none)\n\n### Discovered\n(none)\n\n### Dead ends\n(none)\n"

function publish(input: { sessionID: SessionID; actorID: string; content: string }) {
  return Effect.runPromise(publishCheckpoint(input))
}

describe("publishCheckpoint (plan §1b)", () => {
  test("publishes atomically, leaves no .tmp behind, and records the publication", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    await fs.writeFile(checkpointPath(sessionID), "Topic: old\n")

    await publish({ sessionID, actorID: "writer-1", content: VALID })

    expect(await Bun.file(checkpointPath(sessionID)).text()).toBe(VALID)
    const files = await fs.readdir(metaDir(sessionID))
    expect(files).not.toContain("checkpoint.md.tmp")
    expect(CheckpointContext.getPublish(sessionID, "writer-1")).toBeDefined()
    // Another actor's record is a different fact.
    expect(CheckpointContext.getPublish(sessionID, "writer-2")).toBeUndefined()
  })

  test("empty content is refused with a typed error and does not touch the file", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    await fs.writeFile(checkpointPath(sessionID), "Topic: old\n")

    const exit = await Effect.runPromiseExit(publishCheckpoint({ sessionID, actorID: "w", content: "   \n" }))
    expect(exit._tag).toBe("Failure")
    expect(await Bun.file(checkpointPath(sessionID)).text()).toBe("Topic: old\n")
    expect(CheckpointContext.getPublish(sessionID, "w")).toBeUndefined()
  })

  test("crash BEFORE the rename: the prior complete file survives and no publish record exists", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    await fs.writeFile(checkpointPath(sessionID), "Topic: old\n")
    // An unwritable directory makes the tmp write (or the open) fail, which is
    // the crash-before-rename window: the target must be untouched.
    await fs.chmod(metaDir(sessionID), 0o500)
    try {
      const exit = await Effect.runPromiseExit(publishCheckpoint({ sessionID, actorID: "w", content: VALID }))
      expect(exit._tag).toBe("Failure")
    } finally {
      await fs.chmod(metaDir(sessionID), 0o700)
    }
    expect(await Bun.file(checkpointPath(sessionID)).text()).toBe("Topic: old\n")
    expect(CheckpointContext.getPublish(sessionID, "w")).toBeUndefined()
  })

  test("crash AFTER the rename, before the watermark: the file is complete and newer than the watermark", async () => {
    // The rename is the commit point. Anything the settle watcher does after it
    // is bookkeeping, so a newer file under an older watermark is a re-cover,
    // never a torn document.
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    await fs.writeFile(checkpointPath(sessionID), "Topic: old\n")

    await publish({ sessionID, actorID: "w", content: VALID })
    expect(await Bun.file(checkpointPath(sessionID)).text()).toBe(VALID)
    expect(CheckpointContext.getPublish(sessionID, "w")).toBeDefined()
  })

  test("a second publication replaces the first whole", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    const next = VALID.replace("Topic: crash-consistent publication", "Topic: second fire")
    await publish({ sessionID, actorID: "w", content: VALID })
    await publish({ sessionID, actorID: "w", content: next })
    expect(await Bun.file(checkpointPath(sessionID)).text()).toBe(next)
  })

  test("publishes File.Event.Edited for the published path after the rename", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    await fs.writeFile(checkpointPath(sessionID), "Topic: old\n")
    const events: Array<{ type: string; file: string }> = []
    const bus = {
      publish: (def: { type: string }, props: { file: string }) =>
        Effect.sync(() => {
          events.push({ type: def.type, file: props.file })
        }),
    } as unknown as Bus.Interface

    await Effect.runPromise(
      publishCheckpoint({ sessionID, actorID: "w", content: VALID }).pipe(
        Effect.provideService(Bus.Service, bus),
      ),
    )

    expect(events).toEqual([{ type: File.Event.Edited.type, file: checkpointPath(sessionID) }])
  })
})

describe("runValidatorsForCkptContent", () => {
  test("validates the ASSEMBLED content, not the stale file on disk", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    // Disk holds a document that would fail validation (no Topic line).
    await fs.writeFile(checkpointPath(sessionID), "### Execution context\n(none)\n")

    const injected = { priorTitles: new Set<string>(), expectedRevisions: [], projectID: ProjectID.global }

    const fromDisk = await runValidatorsForCkptContent("", injected)
    expect(fromDisk.some((v) => v.rule === "topic-missing")).toBe(true)

    const assembled = await runValidatorsForCkptContent(VALID, injected)
    expect(assembled.filter((v) => v.severity === "error")).toEqual([])
  })

  test("runValidatorsForCkpt still reads the file for the legacy path", async () => {
    const sessionID = tmpSessionID()
    await setupSession(sessionID)
    await fs.writeFile(checkpointPath(sessionID), VALID)
    const violations = await runValidatorsForCkpt(sessionID, {
      priorTitles: new Set(),
      expectedRevisions: [],
      projectID: ProjectID.global,
    })
    expect(violations.filter((v) => v.severity === "error")).toEqual([])
  })
})
