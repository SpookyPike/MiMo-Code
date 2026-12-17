import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "fs/promises"
import * as path from "path"
import type { ActorMatcher, ActorPreStopInput, ActorStopOutput, PluginInput } from "@mimo-ai/plugin"
import { CheckpointSplitoverPlugin } from "../../src/plugin/checkpoint-splitover"
import { matchesActor } from "../../src/plugin/matcher"
import * as CheckpointContext from "../../src/session/checkpoint-context"
import { checkpointPath, memoryPath, metaDir, notesPath } from "../../src/session/checkpoint-paths"
import { CHECKPOINT_TEMPLATE, NOTES_TEMPLATE } from "../../src/session/checkpoint-templates"
import { applySectionBatches, assemblePatch, hashContent, indexSections } from "../../src/session/checkpoint-merge"
import type { PatchState } from "../../src/session/checkpoint-context"
import type { SessionID } from "../../src/session/schema"
import type { ProjectID } from "../../src/project/schema"

afterEach(() => {
  CheckpointContext._reset()
})

function tmpSessionID(): SessionID {
  return ("s_" + Math.random().toString(36).slice(2, 10)) as SessionID
}

function tmpProjectID(): ProjectID {
  return ("proj_test_" + Math.random().toString(36).slice(2, 10)) as ProjectID
}

function fakeInput(projectID: ProjectID, opts?: { writerPatch?: boolean }): PluginInput {
  return {
    // The hook reads `checkpoint.writer_patch` over the plugin client (the same
    // predicate the write gate uses for the no-attempt case), so the stub is
    // part of the fixture: default OFF = the pre-existing legacy flow.
    client: {
      config: {
        get: async () => ({ data: { checkpoint: { writer_patch: opts?.writerPatch === true } } }),
      },
    },
    project: { id: projectID },
    directory: "",
    worktree: "",
    experimental_workspace: { register() {} },
    serverUrl: new URL("http://localhost:4096"),
    $: undefined,
  } as unknown as PluginInput
}

function fakeStopInput(sessionID: SessionID): ActorPreStopInput {
  return {
    sessionID,
    actorID: "act_test",
    agentType: "checkpoint-writer",
    mode: "subagent",
    lifecycle: "ephemeral",
    task: "checkpoint",
    iteration: 0,
  }
}

async function setupSession(sessionID: SessionID, projectID: ProjectID): Promise<void> {
  await fs.mkdir(metaDir(sessionID), { recursive: true })
  await fs.mkdir(path.dirname(memoryPath(projectID)), { recursive: true })
}

const CLEAN_CHECKPOINT = `Topic: clean test checkpoint

### Execution context
(none)

### Live resources
(none)

### Session metadata
(none)

### Discovered
(none)

### Dead ends
(none)
`

const CLEAN_MEMORY = `## Rules
short rule
`

describe("CheckpointSplitoverPlugin", () => {
  test("clean checkpoint -> no reentry", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    await setupSession(sessionID, projectID)
    await fs.writeFile(checkpointPath(sessionID), CLEAN_CHECKPOINT)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object with matcher+run")

    const output: ActorStopOutput = {}
    await reg.run(fakeStopInput(sessionID), output)

    expect(output.continue).toBeUndefined()
    expect(output.reason).toBeUndefined()
  })

  test("extract-required → buildExtractionReflection in reason", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    await setupSession(sessionID, projectID)
    // §1 Active intent budget is 500 tokens (~2000 chars). Blow past it.
    const oversized = "## §1 Active intent\n" + "x ".repeat(3000) + "\n"
    await fs.writeFile(checkpointPath(sessionID), oversized)
    await fs.writeFile(memoryPath(projectID), "## Rules\nok\n")

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run(fakeStopInput(sessionID), output)

    expect(output.continue).toBe(true)
    expect(output.reason).toBeDefined()
    expect(output.reason!).toContain("EXTRACTION REQUIRED")
    expect(output.reason!).toContain("spillover")
  })

  test("regular error → buildReflectionMessage in reason", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    await setupSession(sessionID, projectID)
    // checkpoint-validator emits severity:"error" with rule "topic-missing" when
    // the file is empty (checkpoint-retry.ts line 62-68). Create empty checkpoint.md.
    await fs.writeFile(checkpointPath(sessionID), "")
    await fs.writeFile(memoryPath(projectID), "## Rules\nshort\n")

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run(fakeStopInput(sessionID), output)

    expect(output.continue).toBe(true)
    expect(output.reason).toBeDefined()
    expect(output.reason!).toContain("<system-reminder>")
    expect(output.reason!).toContain("CHECKPOINT_PATH = ")
    expect(output.reason!).toContain("MEMORY_PATH     = ")
  })

  test("extract-required carries both the extraction and validation reflection in one round", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    await setupSession(sessionID, projectID)
    // §1 Active intent over budget AND missing required sections/topic (errors).
    // Both surfaces must reach the writer in the same round.
    const oversized = "## §1 Active intent\n" + "x ".repeat(3000) + "\n"
    await fs.writeFile(checkpointPath(sessionID), oversized)
    await fs.writeFile(memoryPath(projectID), "")  // empty memory file

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run(fakeStopInput(sessionID), output)

    expect(output.continue).toBe(true)
    expect(output.reason!).toContain("EXTRACTION REQUIRED")
    expect(output.reason!).toContain("<system-reminder>")
    expect(output.reason!).toContain("Topic:")
  })

  test("hook never throws on pathological session IDs", async () => {
    // Different inputs route through different paths (graceful empty → error
    // branch, or genuine throw → catch). The universal invariant is: no
    // exception escapes the hook.
    const hooks = await CheckpointSplitoverPlugin(fakeInput(tmpProjectID()))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const cases: SessionID[] = [
      ("") as SessionID,
      ("s_/../../etc/passwd") as SessionID,
      ("s_nonexistent_session") as SessionID,
    ]
    for (const sid of cases) {
      const output: ActorStopOutput = {}
      await expect(reg.run(fakeStopInput(sid), output)).resolves.toBeUndefined()
    }
  })

  test("synchronous validator throw → caught by plugin (output untouched, no exception)", async () => {
    // NUL byte in session ID forces Bun.file() to throw synchronously inside
    // runValidatorsForCkpt — escaping the validator's own .catch(() => "")
    // handler. The plugin's outer try/catch must catch it.
    //
    // Load-bearing assertions:
    //   - resolves.toBeUndefined: catch path swallowed the exception.
    //   - output.continue undefined: distinguishes "catch fired" from
    //     "validator returned gracefully with topic-missing error" (which
    //     would set continue=true).
    const hooks = await CheckpointSplitoverPlugin(fakeInput(tmpProjectID()))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await expect(reg.run(fakeStopInput(("s_\x00bad") as SessionID), output)).resolves.toBeUndefined()
    expect(output.continue).toBeUndefined()
    expect(output.reason).toBeUndefined()
  })

  test("warn-only → no reentry", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    await setupSession(sessionID, projectID)
    // validateSnapshot and validateLearning both emit severity:"warn" rule
    // "topic-too-long" when the Topic: line exceeds TOPIC_MAX_CHARS (80). Use
    // the clean v5 checkpoint skeleton but stretch the topic over 80 chars.
    // All required sub-sections are present in order with (none) placeholders,
    // so no error/extract-required violations fire. Result: 2 warn violations
    // (one per validator) → plugin must leave output untouched regardless.
    const longTopic = "a".repeat(120) // > 80 char limit
    const warnOnlyCheckpoint =
      `Topic: ${longTopic}\n` +
      `\n` +
      `### Execution context\n(none)\n\n` +
      `### Live resources\n(none)\n\n` +
      `### Session metadata\n(none)\n\n` +
      `### Discovered\n(none)\n\n` +
      `### Dead ends\n(none)\n`
    await fs.writeFile(checkpointPath(sessionID), warnOnlyCheckpoint)
    await fs.writeFile(memoryPath(projectID), "## Rules\nshort\n")

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run(fakeStopInput(sessionID), output)

    // The fixture produces warn-level violations only (topic-too-long).
    // Plugin output must stay untouched regardless of warn count.
    expect(output.continue).toBeUndefined()
    expect(output.reason).toBeUndefined()
  })

  test("matcher includes checkpoint-writer and excludes other agents", async () => {
    const hooks = await CheckpointSplitoverPlugin(fakeInput(tmpProjectID()))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")
    const matcher: ActorMatcher | undefined = reg.matcher

    expect(matchesActor(matcher, { mode: "subagent", agentType: "checkpoint-writer" })).toBe(true)

    // Any agentType not in the include list is rejected — independent of BUILT_IN_AGENTS membership.
    expect(matchesActor(matcher, { mode: "subagent", agentType: "general" })).toBe(false)
    expect(matchesActor(matcher, { mode: "subagent", agentType: "build" })).toBe(false)
    expect(matchesActor(matcher, { mode: "subagent", agentType: "summary" })).toBe(false)

    // Non-built-in custom agents also excluded (include is strict)
    expect(matchesActor(matcher, { mode: "subagent", agentType: "custom" })).toBe(false)
  })

  test("refining a carried-forward Discovered entry in place publishes (warn only)", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_refine"
    await setupSession(sessionID, projectID)
    // Pre-populate CheckpointContext so the splitover hook sees a non-empty
    // priorTitles when it runs validateLearning.
    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map([["Reuse Bun.file() not fs.readFile", "- Reuse Bun.file() not fs.readFile\n  Why: older reason\n  How to apply: older approach"]]),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(""),
    })
    // Writer refined the prior entry: the same title with an added condition
    // must not be rejected (it used to error and push the writer to delete it).
    const refinedCheckpoint = `Topic: writer-output

### Execution context
(none)

### Live resources
(none)

### Session metadata
(none)

### Discovered
- Reuse Bun.file() not fs.readFile
  Why: faster
  How to apply: replace fs.readFile sites
  Holds on bun >= 1.3

### Dead ends
(none)
`
    await fs.writeFile(checkpointPath(sessionID), refinedCheckpoint)
    await fs.writeFile(memoryPath(projectID), "## Rules\nx\n")

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    const input: ActorPreStopInput = { ...fakeStopInput(sessionID), actorID }
    await reg.run(input, output)

    expect(output.continue).toBeUndefined()
    expect(output.reason).toBeUndefined()
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeDefined()
  })

  test("a carried-forward unchanged Discovered entry is not a duplicate", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_carry"
    await setupSession(sessionID, projectID)
    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map([
        ["Carry me", "- Carry me\n  Why: stable\n  How to apply: keep"],
      ]),
      expectedRevisions: [],
    })
    const body = `Topic: carried checkpoint

### Execution context
(none)

### Live resources
(none)

### Session metadata
(none)

### Discovered
- Carry me
  Why: stable
  How to apply: keep

### Dead ends
(none)
`
    await fs.writeFile(checkpointPath(sessionID), body)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBeUndefined()
    expect(output.reason).toBeUndefined()
  })

  test("no CheckpointContext entry: fallback to empty (D₁ behaviour)", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    await setupSession(sessionID, projectID)
    // No CheckpointContext.set call — entry is missing.
    // Write a clean checkpoint so without priorTitles, no validateLearning
    // violation can fire. Plugin should fall back to EMPTY_CTX and produce
    // no reentry signal.
    await fs.writeFile(checkpointPath(sessionID), CLEAN_CHECKPOINT)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run(fakeStopInput(sessionID), output)

    expect(output.continue).toBeUndefined()
    expect(output.reason).toBeUndefined()
  })

  // -------------------------------------------------------------------------
  // Regression: absent attempt entry must agree with the write gate
  // -------------------------------------------------------------------------
  // tool/memory-path-guard.ts refuses a patch-mode writer's direct checkpoint.md
  // write when NO attempt is registered and `checkpoint.writer_patch` is on
  // (fail-closed window: spawn returned, CheckpointContext.set not yet run, or a
  // resumed actor whose entry is gone). preStop used to legacy-validate the disk
  // copy in exactly that state — a file nothing was allowed to write — and
  // reflected `topic-missing` until MAX_PRE_REACT. Same predicate, same
  // direction: abandon, publish nothing, hold the watermark.
  describe("no attempt entry vs writer_patch", () => {
    // Empty checkpoint.md is the discriminator: legacy mode reports
    // topic-missing on it, so "no reflection" proves validation never ran.
    async function emptyCheckpointSession(): Promise<{ sessionID: SessionID; projectID: ProjectID }> {
      const sessionID = tmpSessionID()
      const projectID = tmpProjectID()
      await setupSession(sessionID, projectID)
      await fs.writeFile(checkpointPath(sessionID), "")
      await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
      return { sessionID, projectID }
    }

    test("absent entry + writer_patch on → abandon: no legacy validation, no publish", async () => {
      const { sessionID, projectID } = await emptyCheckpointSession()
      const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID, { writerPatch: true }))
      const reg = hooks["actor.preStop"]
      if (!reg || typeof reg === "function") throw new Error("expected registration object")

      const output: ActorStopOutput = {}
      await reg.run(fakeStopInput(sessionID), output)

      expect(output.continue).toBeUndefined()
      expect(output.reason).toBeUndefined()
      expect(CheckpointContext.getPublish(sessionID, "act_test")).toBeUndefined()
    })

    test("absent entry + writer_patch off → legacy validation still runs", async () => {
      const { sessionID, projectID } = await emptyCheckpointSession()
      const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID, { writerPatch: false }))
      const reg = hooks["actor.preStop"]
      if (!reg || typeof reg === "function") throw new Error("expected registration object")

      const output: ActorStopOutput = {}
      await reg.run(fakeStopInput(sessionID), output)

      expect(output.continue).toBe(true)
      expect(output.reason!).toContain("CHECKPOINT_PATH = ")
    })

    test("absent entry + unreadable config → fails closed (abandon, no reflection)", async () => {
      const { sessionID, projectID } = await emptyCheckpointSession()
      const input = { ...fakeInput(projectID), client: {} } as unknown as PluginInput
      const hooks = await CheckpointSplitoverPlugin(input)
      const reg = hooks["actor.preStop"]
      if (!reg || typeof reg === "function") throw new Error("expected registration object")

      const output: ActorStopOutput = {}
      await reg.run(fakeStopInput(sessionID), output)

      expect(output.continue).toBeUndefined()
      expect(CheckpointContext.getPublish(sessionID, "act_test")).toBeUndefined()
    })
  })

  // -------------------------------------------------------------------------
  // Regression: child-session writer (Axis A) must read PARENT's checkpoint.md
  // -------------------------------------------------------------------------
  // Post-Axis-A, the writer runs under a fresh child session: input.sessionID
  // is the child's id, but the writer composes checkpoint.md / memory.md at
  // paths derived from the PARENT's session id. Without a parentSessionID
  // fallback, the splitover plugin reads checkpointPath(child) → file missing
  // → false `topic-missing` error → wrong-path retry loop. Ditto for
  // CheckpointContext lookup (set by parent, looked up by child = miss).
  //
  // Fix: the plugin reads `(parentSessionID ?? sessionID)` so:
  //   • checkpoint-writer (parent ≠ child) reads from parent's path.
  //   • dream/distill (parent === child === sessionID) keep working via the
  //     fallback.
  describe("parentSessionID fallback (child-session writer)", () => {
    test("clean parent's checkpoint + child's input.sessionID → no violation", async () => {
      const parentID = tmpSessionID()
      const childID = tmpSessionID()
      const projectID = tmpProjectID()
      // Provision PARENT's metaDir + write a clean checkpoint there.
      // CHILD's metaDir is intentionally NOT created — proves the plugin
      // does not consult the child's path.
      await setupSession(parentID, projectID)
      await fs.writeFile(checkpointPath(parentID), CLEAN_CHECKPOINT)
      await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)

      const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
      const reg = hooks["actor.preStop"]
      if (!reg || typeof reg === "function") throw new Error("expected registration object")

      // Simulate the post-Axis-A spawn shape: sessionID=child, parentSessionID=parent.
      const input: ActorPreStopInput = { ...fakeStopInput(childID), parentSessionID: parentID }
      const output: ActorStopOutput = {}
      await reg.run(input, output)

      // No violation → output untouched. Without the fallback the plugin would
      // read checkpointPath(child) → missing → set continue=true with a
      // topic-missing error, failing this assertion.
      expect(output.continue).toBeUndefined()
      expect(output.reason).toBeUndefined()
    })

    test("CheckpointContext lookup uses the parent session: the parent-keyed patch attempt publishes", async () => {
      const parentID = tmpSessionID()
      const childID = tmpSessionID()
      const projectID = tmpProjectID()
      const actorID = "act_patch_child"
      await setupSession(parentID, projectID)
      await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
      await fs.writeFile(checkpointPath(parentID), "")
      // Producer (tryStartCheckpointWriter) seeds CheckpointContext keyed on
      // the PARENT session while the writer's input carries the CHILD session.
      // A child-only lookup would miss the attempt and publish nothing.
      CheckpointContext.set(parentID, actorID, {
        priorTitles: new Map(),
        expectedRevisions: [],
        patch: patchState(PATCH_BASE, [{ section: "§5", body: "patched via child", source_message_ids: [] }]),
      })

      const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
      const reg = hooks["actor.preStop"]
      if (!reg || typeof reg === "function") throw new Error("expected registration object")

      const input: ActorPreStopInput = {
        ...fakeStopInput(childID),
        actorID,
        parentSessionID: parentID,
      }
      const output: ActorStopOutput = {}
      await reg.run(input, output)

      expect(output.continue).toBeUndefined()
      expect(CheckpointContext.getPublish(parentID, actorID)).toBeDefined()
      expect(await Bun.file(checkpointPath(parentID)).text()).toContain("patched via child")
    })

    test("dream/distill shape (no parentSessionID) still works via fallback", async () => {
      // For agents that don't get the child-session redirect, parent === child
      // and parentSessionID is undefined. The `?? sessionID` fallback must
      // preserve current behavior.
      const sessionID = tmpSessionID()
      const projectID = tmpProjectID()
      await setupSession(sessionID, projectID)
      await fs.writeFile(checkpointPath(sessionID), CLEAN_CHECKPOINT)
      await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)

      const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
      const reg = hooks["actor.preStop"]
      if (!reg || typeof reg === "function") throw new Error("expected registration object")

      // No parentSessionID set — same shape as today's dream/distill.
      const output: ActorStopOutput = {}
      await reg.run(fakeStopInput(sessionID), output)

      expect(output.continue).toBeUndefined()
      expect(output.reason).toBeUndefined()
    })
  })
})

// ---------------------------------------------------------------------------
// Patch mode (plan §1b + §2): preStop validates the ASSEMBLED document, then
// publishes atomically. The disk copy is stale by construction until publish.
// ---------------------------------------------------------------------------
/**
 * A checkpoint.md that passes the content validator: the raw template lacks the
 * `### Execution context` / `### Live resources` / `### Session metadata` /
 * `### Discovered` / `### Dead ends` sub-sections the validator requires, and
 * those live inside §9 and §7 in a real v5 file.
 */
const PATCH_BASE =
  "Topic: patch fixture\n\n" +
  applySectionBatches(CHECKPOINT_TEMPLATE, [
    { section: "§7", body: "### Discovered\n(none)\n\n### Dead ends\n(none)", source_message_ids: [] },
    {
      section: "§9",
      body: "### Execution context\n(none)\n\n### Live resources\n(none)\n\n### Session metadata\n(none)",
      source_message_ids: [],
    },
  ]).content

function patchState(base: string, batches: PatchState["batches"]): PatchState {
  return {
    base,
    baseHash: hashContent(base),
    batches,
    resnapshots: 0,
    fallback: false,
    correctiveRounds: 0,
    extractRounds: 0,
    maxCorrectiveRounds: 1,
    patchTokens: 0,
  }
}

describe("CheckpointSplitoverPlugin — patch mode", () => {
  test("valid assembled content is published, notes reset, and the disk copy never had to match", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_patch_ok"
    await setupSession(sessionID, projectID)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
    // Disk checkpoint.md is EMPTY: the writer never wrote it. A disk-reading
    // validator would emit topic-missing and loop the writer.
    await fs.writeFile(checkpointPath(sessionID), "")
    await fs.writeFile(notesPath(sessionID), "# Session notes\n\n## [turn 1] keep me\n")

    const base = PATCH_BASE
    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(base),
      patch: patchState(base, [{ section: "§5", body: "patched body", source_message_ids: ["msg_1"] }]),
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBeUndefined()
    expect(output.reason).toBeUndefined()

    const published = await Bun.file(checkpointPath(sessionID)).text()
    expect(published).toContain("patched body")
    expect(published).toContain("### Execution context")
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeDefined()

    // Notes reset happens HARNESS-side, after publication.
    expect(await Bun.file(notesPath(sessionID)).text()).toBe(NOTES_TEMPLATE)
  })

  test("extract-required in patch mode → corrective round tells the writer to use checkpoint_patch, never edit checkpoint.md", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_patch_extract"
    await setupSession(sessionID, projectID)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
    await fs.writeFile(checkpointPath(sessionID), "")

    // §1 budget is 500 tokens; a 3000-char body blows past it and triggers extract-required.
    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      patch: patchState(PATCH_BASE, [
        { section: "§1", body: "x ".repeat(1500), source_message_ids: [] },
      ]),
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBe(true)
    expect(output.reason!).toContain("EXTRACTION REQUIRED")
    expect(output.reason!).toContain("checkpoint_patch")
    expect(output.reason!).toContain("do NOT edit checkpoint.md directly")
    expect(output.reason!).not.toContain("edit the main file")
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeUndefined()
    // Extraction spends its own one-shot budget, never a corrective round.
    expect(CheckpointContext.peek(sessionID, actorID)?.patch?.extractRounds).toBe(1)
    expect(CheckpointContext.peek(sessionID, actorID)?.patch?.correctiveRounds).toBe(0)

    // A second extraction request is abandoned like a ceiling hit: no re-entry,
    // no publish.
    const second: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, second)
    expect(second.continue).toBeUndefined()
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeUndefined()
    expect(CheckpointContext.peek(sessionID, actorID)?.patch?.extractRounds).toBe(1)
  })

  test("patch mode extract-required + validation error surfaces both in one reflection", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_patch_extract_error"
    await setupSession(sessionID, projectID)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
    await fs.writeFile(checkpointPath(sessionID), "")

    // Drop the Topic line from the base (topic-missing error) and blow §1's
    // budget (section-budget-exceeded extract-required) in one assembled doc.
    const base = PATCH_BASE.replace(/^Topic: patch fixture\n\n/, "")
    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      patch: patchState(base, [{ section: "§1", body: "x ".repeat(1500), source_message_ids: [] }]),
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBe(true)
    expect(output.reason!).toContain("EXTRACTION REQUIRED")
    expect(output.reason!).toContain("<system-reminder>")
    expect(output.reason!).toContain("Topic")
  })

  test("no batches → one corrective round, nothing published", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_patch_empty"
    await setupSession(sessionID, projectID)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
    await fs.writeFile(checkpointPath(sessionID), "")
    await fs.writeFile(notesPath(sessionID), "# Session notes\n\n## [turn 1] keep me\n")

    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      patch: patchState(PATCH_BASE, []),
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBe(true)
    expect(output.reason).toContain("checkpoint_patch")
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeUndefined()
    // No publish → notes must NOT be reset: that would lose them.
    expect(await Bun.file(notesPath(sessionID)).text()).toContain("keep me")

    // Second attempt exhausts the corrective ceiling: no reentry, still no
    // publish — so the settle watcher leaves the watermark alone and the range
    // is re-covered instead of skipped.
    const second: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, second)
    expect(second.continue).toBeUndefined()
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeUndefined()
  })

  test("invalid assembled content → corrective reflection, nothing published", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_patch_bad"
    await setupSession(sessionID, projectID)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
    await fs.writeFile(checkpointPath(sessionID), "")

    // A batch that strips the required Topic line out of the document: the
    // assembled content, not the disk, is what must fail.
    const base = "### Execution context\n(none)\n\n### Live resources\n(none)\n\n### Session metadata\n(none)\n"
    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      patch: patchState(base, [{ section: "§5", body: "body", source_message_ids: [] }]),
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBe(true)
    expect(output.reason).toContain("<system-reminder>")
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeUndefined()
  })

  test("an unknown batch section gets a corrective round naming the valid headings", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_patch_unknown"
    await setupSession(sessionID, projectID)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
    await fs.writeFile(checkpointPath(sessionID), "")

    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      patch: patchState(PATCH_BASE, [{ section: "§77 Nowhere", body: "x", source_message_ids: [] }]),
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBe(true)
    expect(output.reason).toContain("§77 Nowhere")
    expect(output.reason).toContain("§5 Current work")
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeUndefined()
  })

  test("a FALLBACK attempt publishes the writer's direct edits, not the stale assembly", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_patch_fallback"
    await setupSession(sessionID, projectID)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
    await fs.writeFile(notesPath(sessionID), "# Session notes\n\n## [turn 1] keep me\n")

    // The attempt fell back (batch ceiling), and the writer followed the tool's
    // instruction to edit CHECKPOINT_PATH directly.
    const directEdit = PATCH_BASE.replace("§5 Current work\n", "§5 Current work\nlegacy direct edit\n")
    await fs.writeFile(checkpointPath(sessionID), directEdit)

    const state = patchState(PATCH_BASE, [{ section: "§5", body: "stale batch body", source_message_ids: [] }])
    state.fallback = true
    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(PATCH_BASE),
      patch: state,
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    // Publishing the assembled document would have restored the base and thrown
    // the direct edit away while still advancing the watermark.
    const published = await Bun.file(checkpointPath(sessionID)).text()
    expect(published).toContain("legacy direct edit")
    expect(published).not.toContain("stale batch body")
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeDefined()
    // A2: the fire began in patch mode, where the prompt forbids the model from
    // touching notes.md, so the harness must still reset it after the fallback.
    expect(await Bun.file(notesPath(sessionID)).text()).toBe(NOTES_TEMPLATE)
  })
})

describe("CheckpointSplitoverPlugin — publication provenance (D16)", () => {
  test("legacy mode records a publication only when THIS fire changed the file", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_legacy_publish"
    await setupSession(sessionID, projectID)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)

    // Pre-fire document; the writer then edits it in place.
    const preFire = CLEAN_CHECKPOINT
    const written = CLEAN_CHECKPOINT.replace("(none)", "(none)\nwritten by this fire")
    await fs.writeFile(checkpointPath(sessionID), written)

    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(preFire),
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBeUndefined()
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeDefined()
  })

  test("legacy mode does NOT publish when the fire left a previous fire's file untouched", async () => {
    // D16: a valid file on disk is not proof that THIS fire wrote it. The
    // previous fire's checkpoint passes validation, so without the pre-fire
    // hash the watermark would advance over a span nothing covers.
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_legacy_stale"
    await setupSession(sessionID, projectID)
    await fs.writeFile(checkpointPath(sessionID), CLEAN_CHECKPOINT)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)

    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(CLEAN_CHECKPOINT),
      memoryHashAtStart: hashContent(CLEAN_MEMORY),
      memoryTouchedByWriter: true,
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBeUndefined()
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeUndefined()
  })

  test("legacy mode accepts an attributed MEMORY-only change as progress", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_legacy_memory_only"
    await setupSession(sessionID, projectID)
    await fs.writeFile(checkpointPath(sessionID), CLEAN_CHECKPOINT)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY + "- extra rule\n")

    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(CLEAN_CHECKPOINT),
      memoryHashAtStart: hashContent(CLEAN_MEMORY),
      memoryTouchedByWriter: true,
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBeUndefined()
    expect(CheckpointContext.getPublish(sessionID, actorID)?.checkpointChanged).toBe(false)
  })

  test("a MEMORY.md change not attributed to this writer is not progress", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_legacy_memory_unattributed"
    await setupSession(sessionID, projectID)
    await fs.writeFile(checkpointPath(sessionID), CLEAN_CHECKPOINT)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY + "- someone else wrote this\n")

    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(CLEAN_CHECKPOINT),
      memoryHashAtStart: hashContent(CLEAN_MEMORY),
      memoryTouchedByWriter: false,
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBeUndefined()
    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeUndefined()
  })
})

describe("CheckpointSplitoverPlugin — round 2 regressions", () => {
  test("A1: a no-op batch does not publish and does not advance the watermark", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_patch_noop"
    await setupSession(sessionID, projectID)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
    await fs.writeFile(checkpointPath(sessionID), PATCH_BASE)
    await fs.writeFile(notesPath(sessionID), "# Session notes\n\n## [turn 1] keep me\n")

    // The exact body that round-trips to the one the base already has: the
    // merge wraps the body in one leading and two trailing newlines, so
    // dropping one leading newline from the raw slice reproduces it exactly.
    const sections = indexSections(PATCH_BASE)
    const s5 = sections.find((section) => section.title === "§5 Current work")!
    const raw = PATCH_BASE.slice(s5.headEnd, s5.end)
    const noopBody = raw.replace(/^\n/, "").replace(/\s+$/, "")

    const state = patchState(PATCH_BASE, [{ section: "§5", body: noopBody, source_message_ids: [] }])
    // Prove the identity rather than assuming it: this is the whole premise.
    expect(assemblePatch(state).content).toBe(PATCH_BASE)

    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(PATCH_BASE),
      memoryHashAtStart: hashContent(CLEAN_MEMORY),
      memoryTouchedByWriter: true,
      patch: state,
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeUndefined()
    expect(await Bun.file(checkpointPath(sessionID)).text()).toBe(PATCH_BASE)
    // Neither file changed → no publish AND no notes reset (a bare notes drain
    // is not progress).
    expect(await Bun.file(notesPath(sessionID)).text()).toContain("keep me")
  })

  test("A1b: a MEMORY-only change in patch mode publishes without a no-op checkpoint rename", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_patch_memory_only"
    await setupSession(sessionID, projectID)
    await fs.writeFile(checkpointPath(sessionID), PATCH_BASE)
    await fs.writeFile(notesPath(sessionID), "# Session notes\n\n## [turn 1] keep me\n")

    // Pre-fire memory hash differs from what is on disk now: the writer changed
    // only MEMORY.md, leaving checkpoint.md byte-identical.
    const memoryAfter = CLEAN_MEMORY + "- new project rule\n"
    await fs.writeFile(memoryPath(projectID), memoryAfter)

    const sections = indexSections(PATCH_BASE)
    const s5 = sections.find((section) => section.title === "§5 Current work")!
    const raw = PATCH_BASE.slice(s5.headEnd, s5.end)
    const noopBody = raw.replace(/^\n/, "").replace(/\s+$/, "")
    const state = patchState(PATCH_BASE, [{ section: "§5", body: noopBody, source_message_ids: [] }])
    expect(assemblePatch(state).content).toBe(PATCH_BASE)

    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(PATCH_BASE),
      memoryHashAtStart: hashContent(CLEAN_MEMORY),
      memoryTouchedByWriter: true,
      patch: state,
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBeUndefined()
    const publish = CheckpointContext.getPublish(sessionID, actorID)
    expect(publish?.checkpointChanged).toBe(false)
    // The no-op rename was skipped: the file is untouched, still byte-identical.
    expect(await Bun.file(checkpointPath(sessionID)).text()).toBe(PATCH_BASE)
    // A MEMORY-only publish must NOT reset notes: checkpoint.md was not changed.
    expect(await Bun.file(notesPath(sessionID)).text()).toContain("keep me")
  })

  test("A1c: a MEMORY-only patch-mode fire that sends no batch publishes (no corrective round)", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_patch_memory_only_empty"
    await setupSession(sessionID, projectID)
    await fs.writeFile(checkpointPath(sessionID), PATCH_BASE)
    await fs.writeFile(notesPath(sessionID), "# Session notes\n\n## [turn 1] keep me\n")

    const memoryAfter = CLEAN_MEMORY + "- new project rule\n"
    await fs.writeFile(memoryPath(projectID), memoryAfter)

    // A prompt-compliant MEMORY-only fire sends zero batches.
    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(PATCH_BASE),
      memoryHashAtStart: hashContent(CLEAN_MEMORY),
      memoryTouchedByWriter: true,
      patch: patchState(PATCH_BASE, []),
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(output.continue).toBeUndefined()
    expect(CheckpointContext.getPublish(sessionID, actorID)?.checkpointChanged).toBe(false)
    expect(await Bun.file(checkpointPath(sessionID)).text()).toBe(PATCH_BASE)
    expect(await Bun.file(notesPath(sessionID)).text()).toContain("keep me")
  })

  test("A2: a fallback fire still resets notes.md (the model was forbidden from doing it)", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_patch_fallback_notes"
    await setupSession(sessionID, projectID)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
    await fs.writeFile(notesPath(sessionID), "# Session notes\n\n## [turn 1] keep me\n")

    const directEdit = PATCH_BASE.replace("§5 Current work\n", "§5 Current work\nlegacy direct edit\n")
    await fs.writeFile(checkpointPath(sessionID), directEdit)

    const state = patchState(PATCH_BASE, [{ section: "§5", body: "stale", source_message_ids: [] }])
    state.fallback = true
    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(PATCH_BASE),
      patch: state,
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeDefined()
    expect(await Bun.file(notesPath(sessionID)).text()).toBe(NOTES_TEMPLATE)
  })

  test("A2: a pure legacy fire keeps the model-driven reset (no harness reset)", async () => {
    const sessionID = tmpSessionID()
    const projectID = tmpProjectID()
    const actorID = "act_legacy_notes"
    await setupSession(sessionID, projectID)
    await fs.writeFile(memoryPath(projectID), CLEAN_MEMORY)
    await fs.writeFile(notesPath(sessionID), "# Session notes\n\n## [turn 1] keep me\n")
    const written = CLEAN_CHECKPOINT.replace("(none)", "(none)\nwritten")
    await fs.writeFile(checkpointPath(sessionID), written)

    CheckpointContext.set(sessionID, actorID, {
      priorTitles: new Map(),
      expectedRevisions: [],
      checkpointHashAtStart: hashContent(CLEAN_CHECKPOINT),
    })

    const hooks = await CheckpointSplitoverPlugin(fakeInput(projectID))
    const reg = hooks["actor.preStop"]
    if (!reg || typeof reg === "function") throw new Error("expected registration object")

    const output: ActorStopOutput = {}
    await reg.run({ ...fakeStopInput(sessionID), actorID }, output)

    expect(CheckpointContext.getPublish(sessionID, actorID)).toBeDefined()
    expect(await Bun.file(notesPath(sessionID)).text()).toContain("keep me")
  })
})
