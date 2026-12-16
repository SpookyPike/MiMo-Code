import { describe, expect, test, afterEach } from "bun:test"
import { Effect } from "effect"
import * as CheckpointContext from "../../src/session/checkpoint-context"
import type { SessionID } from "../../src/session/schema"

function tmpSessionID(): SessionID {
  return ("s_" + Math.random().toString(36).slice(2, 10)) as SessionID
}

afterEach(() => {
  CheckpointContext._reset()
})

describe("CheckpointContext", () => {
  test("set + get round-trip", () => {
    const sid = tmpSessionID()
    const aid = "act_1"
    const ctx: CheckpointContext.CheckpointContext = {
      priorTitles: new Map([["Foo", "foo-block"], ["Bar", "bar-block"]]),
      expectedRevisions: [{ id: "r1", expectedText: "hello" }],
    }
    CheckpointContext.set(sid, aid, ctx)

    const got = CheckpointContext.get(sid, aid)
    expect(got).toBeDefined()
    expect(got!.priorTitles).toEqual(new Map([["Foo", "foo-block"], ["Bar", "bar-block"]]))
    expect(got!.expectedRevisions).toEqual([{ id: "r1", expectedText: "hello" }])
  })

  test("get returns structuredClone, mutation invisible to next get", () => {
    const sid = tmpSessionID()
    const aid = "act_clone"
    CheckpointContext.set(sid, aid, {
      priorTitles: new Map([["Foo", "foo-block"]]),
      expectedRevisions: [{ id: "r1", expectedText: "original" }],
    })

    const first = CheckpointContext.get(sid, aid)!
    first.priorTitles.set("Bar", "bar-block")
    first.expectedRevisions.push({ id: "r2", expectedText: "added" })

    const second = CheckpointContext.get(sid, aid)!
    expect(second.priorTitles).toEqual(new Map([["Foo", "foo-block"]]))
    expect(second.expectedRevisions).toEqual([{ id: "r1", expectedText: "original" }])
  })

  test("remove deletes entry", () => {
    const sid = tmpSessionID()
    const aid = "act_remove"
    CheckpointContext.set(sid, aid, {
      priorTitles: new Map([["Foo", "foo-block"]]),
      expectedRevisions: [],
    })
    expect(CheckpointContext.get(sid, aid)).toBeDefined()

    CheckpointContext.remove(sid, aid)
    expect(CheckpointContext.get(sid, aid)).toBeUndefined()
  })

  test("remove with a stale writerSessionID leaves a successor writer's context in the slot", () => {
    const sid = tmpSessionID()
    const childA = tmpSessionID()
    const childB = tmpSessionID()
    CheckpointContext.set(sid, "checkpoint-writer-1", {
      priorTitles: new Map(),
      expectedRevisions: [],
      writerSessionID: childA,
    })
    CheckpointContext.set(sid, "checkpoint-writer-1", {
      priorTitles: new Map(),
      expectedRevisions: [],
      writerSessionID: childB,
    })

    // The settling (stale) writer must not evict the successor.
    CheckpointContext.remove(sid, "checkpoint-writer-1", childA)
    expect(CheckpointContext.get(sid, "checkpoint-writer-1")?.writerSessionID).toBe(childB)

    // The current writer's own removal still clears the slot.
    CheckpointContext.remove(sid, "checkpoint-writer-1", childB)
    expect(CheckpointContext.get(sid, "checkpoint-writer-1")).toBeUndefined()
  })

  test("set clears a previous writer's publish record for the reused slot", () => {
    const sid = tmpSessionID()
    const aid = "checkpoint-writer-1"
    CheckpointContext.recordPublish(sid, aid, { checkpointChanged: true })
    expect(CheckpointContext.getPublish(sid, aid)).toBeDefined()

    CheckpointContext.set(sid, aid, {
      priorTitles: new Map(),
      expectedRevisions: [],
      writerSessionID: tmpSessionID(),
    })
    expect(CheckpointContext.getPublish(sid, aid)).toBeUndefined()
  })

  test("get on missing entry returns undefined", () => {
    expect(CheckpointContext.get(tmpSessionID(), "act_never_set")).toBeUndefined()
  })

  test("composite key isolation across sessions and actors", () => {
    const sidA = tmpSessionID()
    const sidB = tmpSessionID()
    CheckpointContext.set(sidA, "act_X", {
      priorTitles: new Map([["FromA", "a-block"]]),
      expectedRevisions: [],
    })
    CheckpointContext.set(sidB, "act_X", {
      priorTitles: new Map([["FromB", "b-block"]]),
      expectedRevisions: [],
    })

    expect(CheckpointContext.get(sidA, "act_X")!.priorTitles).toEqual(new Map([["FromA", "a-block"]]))
    expect(CheckpointContext.get(sidB, "act_X")!.priorTitles).toEqual(new Map([["FromB", "b-block"]]))
    expect(CheckpointContext.get(sidA, "act_Y")).toBeUndefined()
  })

  test("_reset clears all entries", () => {
    const sid = tmpSessionID()
    CheckpointContext.set(sid, "act_a", { priorTitles: new Map(), expectedRevisions: [] })
    CheckpointContext.set(sid, "act_b", { priorTitles: new Map(), expectedRevisions: [] })
    expect(CheckpointContext.get(sid, "act_a")).toBeDefined()
    expect(CheckpointContext.get(sid, "act_b")).toBeDefined()

    CheckpointContext._reset()

    expect(CheckpointContext.get(sid, "act_a")).toBeUndefined()
    expect(CheckpointContext.get(sid, "act_b")).toBeUndefined()
  })

  test("Effect.ensuring cleanup runs even if surrounding Effect fails", async () => {
    const sid = tmpSessionID()
    const aid = "act_failure_path"
    CheckpointContext.set(sid, aid, {
      priorTitles: new Map([["Foo", "foo-block"]]),
      expectedRevisions: [],
    })
    expect(CheckpointContext.get(sid, aid)).toBeDefined()

    // Mirror the orchestrator's pattern: an Effect that does some work,
    // then fails. The ensuring callback must still run.
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.fail(new Error("simulated settle failure"))
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => CheckpointContext.remove(sid, aid)),
        ),
        Effect.catch(() => Effect.succeed("recovered")),
      ),
    )

    expect(CheckpointContext.get(sid, aid)).toBeUndefined()
  })

  test("Effect.ensuring cleanup runs on interrupt", async () => {
    const sid = tmpSessionID()
    const aid = "act_interrupt_path"
    CheckpointContext.set(sid, aid, {
      priorTitles: new Map(),
      expectedRevisions: [],
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.interrupt
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => CheckpointContext.remove(sid, aid)),
        ),
        Effect.catch(() => Effect.succeed("recovered")),
        Effect.catchCause(() => Effect.succeed("recovered")),
      ),
    )

    expect(CheckpointContext.get(sid, aid)).toBeUndefined()
  })
})
