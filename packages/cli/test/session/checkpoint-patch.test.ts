import { describe, expect, test } from "bun:test"
import { CHECKPOINT_TEMPLATE } from "../../src/session/checkpoint-templates"
import {
  applySectionBatches,
  assemblePatch,
  hashContent,
  indexSections,
  resolveSection,
} from "../../src/session/checkpoint-merge"
import { CheckpointPatchTool, applyBatchDecision } from "../../src/session/checkpoint-patch"
import type { PatchState } from "../../src/session/checkpoint-context"
import { Token } from "../../src/util"

/**
 * A checkpoint.md that actually passes the content validator. The raw template
 * does not: the validator requires the legacy `### Execution context` /
 * `### Live resources` / `### Session metadata` / `### Discovered` /
 * `### Dead ends` sub-sections, which live INSIDE §9 and §7 in a real v5 file.
 * Built with applySectionBatches itself so the fixture stays honest.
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

function newPatch(base: string): PatchState {
  return {
    base,
    baseHash: hashContent(base),
    batches: [],
    resnapshots: 0,
    fallback: false,
    correctiveRounds: 0,
    extractRounds: 0,
    maxCorrectiveRounds: 1,
    patchTokens: 0,
  }
}

const LIMITS = { maxBatches: 3, tokenCeiling: 50_000 }

function bodyOf(content: string, section: string): string {
  const sections = indexSections(content)
  const idx = resolveSection(sections, section)
  expect(idx).toBeGreaterThanOrEqual(0)
  const s = sections[idx]
  return content.slice(s.headEnd, s.end)
}

describe("indexSections / resolveSection", () => {
  test("template indexes all 11 sections with the heading and italic line kept out of the body", () => {
    const sections = indexSections(CHECKPOINT_TEMPLATE)
    expect(sections.length).toBe(11)
    expect(sections[0].title).toBe("§1 Active intent")
    // body starts after the heading AND the italic _instruction_ line
    expect(CHECKPOINT_TEMPLATE.slice(sections[0].headEnd)).toMatch(/^\nTopic: \(initial session checkpoint\)\n\n\(none yet\)/)
  })

  test("bare section number resolves, and §1 does not swallow §10", () => {
    const sections = indexSections(CHECKPOINT_TEMPLATE)
    expect(sections[resolveSection(sections, "§5")].title).toBe("§5 Current work")
    expect(sections[resolveSection(sections, "§1")].title).toBe("§1 Active intent")
    expect(sections[resolveSection(sections, "## §10 Design decisions and discussion outcomes")].title).toBe(
      "§10 Design decisions and discussion outcomes",
    )
  })

  test("unknown section resolves to -1", () => {
    const sections = indexSections(CHECKPOINT_TEMPLATE)
    expect(resolveSection(sections, "§99 nope")).toBe(-1)
  })
})

describe("applySectionBatches", () => {
  test("unchanged sections are byte-identical to the base", () => {
    const base = CHECKPOINT_TEMPLATE
    const { content } = applySectionBatches(base, [{ section: "§5", body: "new work body", source_message_ids: [] }])

    const before = indexSections(base)
    const after = indexSections(content)
    expect(after.map((s) => s.title)).toEqual(before.map((s) => s.title))

    for (let i = 0; i < before.length; i++) {
      if (before[i].title === "§5 Current work") continue
      expect(content.slice(after[i].start, after[i].end)).toBe(base.slice(before[i].start, before[i].end))
    }
    expect(bodyOf(content, "§5")).toContain("new work body")
    expect(bodyOf(content, "§5")).not.toContain("(none yet)")
  })

  test("multiple batches over ONE snapshot land together", () => {
    const base = CHECKPOINT_TEMPLATE
    const { content, applied } = applySectionBatches(base, [
      { section: "§1", body: "> exact user words", source_message_ids: ["msg_a"] },
      { section: "§5", body: "editing checkpoint.ts", source_message_ids: ["msg_a", "msg_b"] },
      { section: "§9", body: "branch feat/example", source_message_ids: [] },
    ])
    expect(applied).toEqual(["§1 Active intent", "§5 Current work", "§9 Live resources"])
    expect(bodyOf(content, "§1")).toContain("> exact user words")
    expect(bodyOf(content, "§5")).toContain("editing checkpoint.ts")
    expect(bodyOf(content, "§9")).toContain("branch feat/example")
  })

  test("the italic instruction line survives a replacement", () => {
    const { content } = applySectionBatches(CHECKPOINT_TEMPLATE, [
      { section: "§5", body: "body", source_message_ids: [] },
    ])
    expect(content).toContain(
      "_Description of what was being done immediately before this checkpoint. Mention specific file paths and code locations._",
    )
  })

  test("an unknown section is reported, not silently applied", () => {
    const { unknown, applied } = applySectionBatches(CHECKPOINT_TEMPLATE, [
      { section: "§42 Nothing", body: "x", source_message_ids: [] },
    ])
    expect(unknown).toEqual(["§42 Nothing"])
    expect(applied).toEqual([])
  })

  test("a later batch for the same section wins", () => {
    const { content } = applySectionBatches(CHECKPOINT_TEMPLATE, [
      { section: "§5", body: "first", source_message_ids: [] },
      { section: "§5", body: "second", source_message_ids: [] },
    ])
    expect(bodyOf(content, "§5")).toContain("second")
    expect(bodyOf(content, "§5")).not.toContain("first")
  })
})

describe("applyBatchDecision", () => {
  test("multi-batch merge accumulates against one snapshot", () => {
    const patch = newPatch(PATCH_BASE)
    const first = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§1", body: "a", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(first.ok).toBe(true)
    const second = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§5", body: "b", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(second.ok).toBe(true)

    const assembled = assemblePatch(patch)
    expect(assembled.applied).toEqual(["§1 Active intent", "§5 Current work"])
    expect(assembled.content).toContain("a")
    expect(assembled.content).toContain("b")
  })

  test("a stale caller token is rejected without consuming the re-snapshot", () => {
    const patch = newPatch(PATCH_BASE)
    const out = applyBatchDecision({
      patch,
      baseHash: "deadbeef",
      batches: [{ section: "§1", body: "a", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(out.ok).toBe(false)
    if (out.ok) throw new Error("unreachable")
    expect(out.kind).toBe("stale-hash")
    expect(out.message).toContain(patch.baseHash)
    expect(patch.resnapshots).toBe(0)
    expect(patch.batches.length).toBe(0)
  })

  test("an external edit re-snapshots once and keeps the accumulated batches", () => {
    const patch = newPatch(PATCH_BASE)
    applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§1", body: "from first batch", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })

    // §3, NOT §1 or §5 — the batches rewrite those, so an edit there would be
    // (correctly) overwritten and prove nothing about the re-snapshot.
    const external = PATCH_BASE.replace(/\n\(none\)\n/, "\n(edited by the main agent)\n")
    const out = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§5", body: "from second batch", source_message_ids: [] }],
      onDisk: external,
      limits: LIMITS,
    })
    expect(out.ok).toBe(true)
    expect(patch.resnapshots).toBe(1)
    expect(patch.base).toBe(external)
    expect(patch.baseHash).toBe(hashContent(external))

    const assembled = assemblePatch(patch)
    expect(assembled.content).toContain("from first batch")
    expect(assembled.content).toContain("from second batch")
    expect(assembled.content).toContain("(edited by the main agent)")
  })

  test("A4: a re-snapshot drops batches whose heading the external edit removed", () => {
    const patch = newPatch(PATCH_BASE)
    applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§5", body: "written before the external edit", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(patch.batches.map((b) => b.section)).toEqual(["§5"])

    // A main-agent rewrite that removes the §5 heading entirely.
    const external = PATCH_BASE.replace("## §5 Current work", "## Current work (renamed)")
    const out = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§1", body: "still valid", source_message_ids: [] }],
      onDisk: external,
      limits: LIMITS,
    })

    // The stale §5 batch is gone, so preStop cannot corrective-loop on a section
    // the document no longer has; the valid §1 batch lands.
    expect(patch.resnapshots).toBe(1)
    expect(patch.batches.map((b) => b.section)).toEqual(["§1"])
    expect(out.ok).toBe(true)
    expect(assemblePatch(patch).unknown).toEqual([])
  })

  test("a second external edit falls back to the legacy writer and is counted", () => {
    const patch = newPatch(PATCH_BASE)
    const first = PATCH_BASE.replace(/\n\(none\)\n/, "\none\n")
    applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§1", body: "a", source_message_ids: [] }],
      onDisk: first,
      limits: LIMITS,
    })
    const second = first.replace("one", "two")
    const out = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§5", body: "b", source_message_ids: [] }],
      onDisk: second,
      limits: LIMITS,
    })
    expect(out.ok).toBe(false)
    if (out.ok) throw new Error("unreachable")
    expect(out.kind).toBe("fallback")
    expect(patch.fallback).toBe(true)
    expect(patch.resnapshots).toBe(1)
  })

  test("the batch ceiling falls back and is counted", () => {
    const patch = newPatch(PATCH_BASE)
    applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [
        { section: "§1", body: "a", source_message_ids: [] },
        { section: "§5", body: "b", source_message_ids: [] },
        { section: "§6", body: "c", source_message_ids: [] },
      ],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(patch.batches.length).toBe(3)

    const out = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§7", body: "d", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(out.ok).toBe(false)
    if (out.ok) throw new Error("unreachable")
    expect(out.kind).toBe("fallback")
    expect(patch.fallback).toBe(true)
    expect(patch.batches.length).toBe(3)

    // A fallback attempt stays on the legacy path — no further batches.
    const after = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§7", body: "d", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(after.ok).toBe(false)
  })

  test("the token ceiling falls back and is counted", () => {
    const patch = newPatch(PATCH_BASE)
    const out = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§5", body: "x ".repeat(2_000), source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: { maxBatches: 3, tokenCeiling: 10 },
    })
    expect(out.ok).toBe(false)
    if (out.ok) throw new Error("unreachable")
    expect(out.kind).toBe("fallback")
    expect(patch.fallback).toBe(true)
    expect(patch.patchTokens).toBe(0)
  })

  test("patchTokens recomputes over the unique-section set instead of double-counting a resend", () => {
    const patch = newPatch(PATCH_BASE)
    const big = "x ".repeat(200)
    applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§5", body: big, source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(patch.patchTokens).toBe(Token.estimate(big))

    const small = "tiny body"
    applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§5", body: small, source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(patch.batches.length).toBe(1)
    expect(patch.patchTokens).toBe(Token.estimate(small))
    expect(patch.patchTokens).toBeLessThan(Token.estimate(big))

    applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§1", body: "§1 body", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(patch.patchTokens).toBe(Token.estimate(small) + Token.estimate("§1 body"))
  })

  test("an unknown section is DROPPED, so a corrected resend can succeed", () => {
    const patch = newPatch(PATCH_BASE)
    const out = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§99 Nowhere", body: "x", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(out.ok).toBe(false)
    if (out.ok) throw new Error("unreachable")
    expect(out.kind).toBe("unknown-section")
    expect(out.message).toContain("§99 Nowhere")
    expect(out.message).toContain("§5 Current work")
    expect(out.message).toContain("Dropped")
    expect(patch.fallback).toBe(false)

    // Retaining the bad entry would make the corrective round unpassable: the
    // resend is correct, but the stale name would still be reported at preStop.
    expect(patch.batches).toEqual([])

    const retry = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§5", body: "fixed body", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(retry.ok).toBe(true)
    expect(assemblePatch(patch).unknown).toEqual([])
    expect(assemblePatch(patch).content).toContain("fixed body")
  })

  test("A3: a resend of an already-recorded section REPLACES it, so the ceiling is not consumed", () => {
    const patch = newPatch(PATCH_BASE)
    applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§5", body: "first body", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    // A writer that resends the whole set must not burn its batch budget on
    // sections it already delivered.
    for (let i = 0; i < 4; i++) {
      const out = applyBatchDecision({
        patch,
        baseHash: patch.baseHash,
        batches: [{ section: "§5", body: `body ${i}`, source_message_ids: [] }],
        onDisk: PATCH_BASE,
        limits: LIMITS,
      })
      expect(out.ok).toBe(true)
    }
    expect(patch.batches.length).toBe(1)
    expect(patch.batches[0].body).toBe("body 3")
  })

  test("A3: a mixed batch says the other batches were recorded, and only the drop needs resending", () => {
    const patch = newPatch(PATCH_BASE)
    const out = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [
        { section: "§5", body: "real work", source_message_ids: [] },
        { section: "§6", body: "more real work", source_message_ids: [] },
        { section: "§99 Nowhere", body: "x", source_message_ids: [] },
      ],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(out.ok).toBe(false)
    if (out.ok) throw new Error("unreachable")
    expect(out.kind).toBe("unknown-section")
    expect(out.message).toContain("The other 2 batch(es) were recorded")
    expect(out.message).toContain("resend ONLY the dropped one(s)")
    expect(patch.batches.map((b) => b.section)).toEqual(["§5", "§6"])

    // Resending only the dropped section (with a valid name) now succeeds
    // without touching the ceiling.
    const retry = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [{ section: "§7", body: "third section", source_message_ids: [] }],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(retry.ok).toBe(true)
    expect(patch.batches.length).toBe(3)
    expect(assemblePatch(patch).content).toContain("real work")
    expect(assemblePatch(patch).content).toContain("third section")
  })

  test("a mixed batch keeps the resolvable sections and drops only the bad one", () => {
    const patch = newPatch(PATCH_BASE)
    const out = applyBatchDecision({
      patch,
      baseHash: patch.baseHash,
      batches: [
        { section: "§5", body: "real work", source_message_ids: [] },
        { section: "§99 Nowhere", body: "x", source_message_ids: [] },
      ],
      onDisk: PATCH_BASE,
      limits: LIMITS,
    })
    expect(out.ok).toBe(false)
    expect(patch.batches.map((b) => b.section)).toEqual(["§5"])
    expect(assemblePatch(patch).content).toContain("real work")
  })
})

describe("checkpoint_patch tool", () => {
  test("is registered under the id the writer whitelist names", () => {
    expect(CheckpointPatchTool.id).toBe("checkpoint_patch")
  })
})
