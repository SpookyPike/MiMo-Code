import { describe, expect } from "bun:test"
import * as fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Layer } from "effect"
import { Bus } from "../../src/bus"
import { File } from "../../src/file"
import { Config } from "../../src/config"
import { Agent } from "../../src/agent/agent"
import { Memory } from "../../src/memory"
import { ActorRegistry } from "../../src/actor/registry"
import { Actor, type AgentOutcome } from "../../src/actor/spawn"
import { spawnRef } from "../../src/actor/spawn-ref"
import { TaskRegistry } from "../../src/task/registry"
import { SessionCheckpoint } from "../../src/session/checkpoint"
import { Log } from "../../src/util"
import { Plugin } from "../../src/plugin"
import { provideTmpdirInstance } from "../fixture/fixture"
import { Session as SessionNs } from "../../src/session"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { ProviderTest } from "../fake/provider"
import * as CheckpointContext from "../../src/session/checkpoint-context"
import { checkpointPath, notesPath } from "../../src/session/checkpoint-paths"
import { SessionTable } from "../../src/session/session.sql"
import { Database, eq } from "../../src/storage"
import { testEffect } from "../lib/effect"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"

void Log.init({ print: false })

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

// A controllable actor: each spawn's outcome Deferred is captured into
// `outcomes` so the test can resolve it as success or failure on demand. This
// lets us drive the checkpoint settle-watcher to a chosen terminal state and
// then observe whether the watermark (last_checkpoint_message_id) advanced.
const outcomes: { actorID: string; outcome: Deferred.Deferred<AgentOutcome> }[] = []
const controllableActor = Layer.effect(
  Actor.Service,
  Effect.gen(function* () {
    const prev = spawnRef.current
    let counter = 0
    const impl = Actor.Service.of({
      spawn: (input) =>
        Effect.gen(function* () {
          counter += 1
          const outcome = yield* Deferred.make<AgentOutcome>()
          const actorID = `${input.agentType}-${counter}`
          outcomes.push({ actorID, outcome })
          input.onActorID?.(actorID)
          return { actorID, sessionID: input.sessionID, outcome }
        }),
      cancel: () => Effect.void,
      getForkContext: () => Effect.succeed(undefined),
    })
    spawnRef.current = impl
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (spawnRef.current === impl) spawnRef.current = prev
      }),
    )
    return impl
  }),
)

const deps = Layer.mergeAll(
  ProviderTest.fake().layer,
  Agent.defaultLayer,
  Plugin.defaultLayer,
  Bus.layer,
  Config.defaultLayer,
  Memory.defaultLayer,
  TaskRegistry.defaultLayer,
  ActorRegistry.defaultLayer,
  controllableActor,
)

const env = Layer.mergeAll(
  SessionNs.defaultLayer,
  CrossSpawnSpawner.defaultLayer,
  SessionCheckpoint.layer.pipe(Layer.provide(SessionNs.defaultLayer), Layer.provideMerge(deps)),
)

const it = testEffect(env)

// Seed a session with a few messages (no writer yet).
function seedSessionWithMessages() {
  return Effect.gen(function* () {
    const ssn = yield* SessionNs.Service
    const info = yield* ssn.create({})
    for (let i = 0; i < 2; i++) {
      const user = yield* ssn.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID: info.id,
        agent: "build",
        model: ref,
        time: { created: Date.now() },
      })
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: user.id,
        sessionID: info.id,
        type: "text",
        text: `seed ${i}`,
      })
    }
    return info
  })
}

// Seed a session with a few messages and start a writer. Returns the session
// info AND the exact outcome Deferred for THIS writer (captured by the
// array-length delta, so parallel tests never resolve each other's writer).
function seedAndStartWriter() {
  return Effect.gen(function* () {
    const svc = yield* SessionCheckpoint.Service
    const info = yield* seedSessionWithMessages()
    const idxBefore = outcomes.length
    const started = yield* svc.tryStartCheckpointWriter({
      sessionID: info.id,
      model: { providerID: "test", modelID: "test-model" },
      promptOps: {} as never,
    })
    expect(started).toBe("started")
    const { actorID, outcome } = outcomes[idxBefore]
    return { info, outcome, actorID }
  })
}

function setWatermark(sessionID: SessionID, value: MessageID) {
  return Effect.sync(() =>
    Database.use((d) =>
      d.update(SessionTable).set({ last_checkpoint_message_id: value }).where(eq(SessionTable.id, sessionID)).run(),
    ),
  )
}

describe("checkpoint watermark is transactional (advances only on writer success)", () => {
  it.live(
    "writer FAILURE → last_checkpoint_message_id stays unchanged (delta re-covered next time)",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const svc = yield* SessionCheckpoint.Service
        const { info, outcome } = yield* seedAndStartWriter()

        // Precondition: no watermark yet (first checkpoint). lastBoundary
        // returns null (DB) when unset; normalize null/undefined to falsy.
        const before = yield* svc.lastBoundary(info.id).pipe(Effect.catch(() => Effect.succeed(undefined)))
        expect(before ?? undefined).toBeUndefined()

        // Resolve THIS writer's outcome as FAILURE.
        yield* Deferred.succeed(outcome, { status: "failure", error: "boom" })

        // Give the detached settle watcher time to run. The watermark must NOT
        // advance — otherwise the un-checkpointed delta would be silently
        // skipped by the next rebuild.
        yield* Effect.sleep("500 millis")
        const after = yield* svc.lastBoundary(info.id).pipe(Effect.catch(() => Effect.succeed(undefined)))
        expect(after ?? undefined).toBeUndefined()
      }),
    ),
  )

  it.live(
    "writer SUCCESS → last_checkpoint_message_id advances",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const svc = yield* SessionCheckpoint.Service
        const { info, outcome, actorID } = yield* seedAndStartWriter()

        const before = yield* svc.lastBoundary(info.id).pipe(Effect.catch(() => Effect.succeed(undefined)))
        expect(before ?? undefined).toBeUndefined()

        // A publish record is what the preStop hook writes after the content
        // validator passed and the rename landed. Success alone is not enough:
        // actor/spawn.ts reports success even after the hook gave up.
        CheckpointContext.recordPublish(info.id, actorID)

        // Resolve THIS writer's outcome as SUCCESS.
        yield* Deferred.succeed(outcome, { status: "success" } as AgentOutcome)

        // Poll lastBoundary until the detached settle watcher writes the DB
        // (the watermark advance is not synchronous with resolving the outcome).
        let wm: MessageID | undefined
        for (let i = 0; i < 40; i++) {
          wm = yield* svc.lastBoundary(info.id).pipe(Effect.catch(() => Effect.succeed(undefined)))
          if (wm) break
          yield* Effect.sleep("50 millis")
        }
        expect(wm).toBeTruthy()
      }),
    ),
  )

  it.live(
    "writer SUCCESS with a publish record publishes File.Event.Edited for the checkpoint path",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const svc = yield* SessionCheckpoint.Service
        const bus = yield* Bus.Service
        const edited: string[] = []
        yield* bus.subscribeCallback(File.Event.Edited, (evt) => {
          edited.push(evt.properties.file)
        })
        const { info, outcome, actorID } = yield* seedAndStartWriter()

        CheckpointContext.recordPublish(info.id, actorID)
        yield* Deferred.succeed(outcome, { status: "success" } as AgentOutcome)

        for (let i = 0; i < 50 && edited.length === 0; i++) {
          yield* Effect.sleep("20 millis")
        }
        expect(edited).toContain(checkpointPath(info.id))
      }),
    ),
  )

  it.live(
    "a MEMORY-only publish record does not emit File.Event.Edited for checkpoint.md",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const svc = yield* SessionCheckpoint.Service
        const bus = yield* Bus.Service
        const edited: string[] = []
        yield* bus.subscribeCallback(File.Event.Edited, (evt) => {
          edited.push(evt.properties.file)
        })
        const { info, outcome, actorID } = yield* seedAndStartWriter()

        CheckpointContext.recordPublish(info.id, actorID, { checkpointChanged: false })
        yield* Deferred.succeed(outcome, { status: "success" } as AgentOutcome)

        let wm: MessageID | undefined
        for (let i = 0; i < 40; i++) {
          wm = yield* svc.lastBoundary(info.id).pipe(Effect.catch(() => Effect.succeed(undefined)))
          if (wm) break
          yield* Effect.sleep("50 millis")
        }
        expect(wm).toBeTruthy()
        yield* Effect.sleep("100 millis")
        expect(edited).not.toContain(checkpointPath(info.id))
      }),
    ),
  )

  it.live(
    "writer SUCCESS with NO publish record → watermark does NOT advance (preStop gave up after MAX_PRE_REACT)",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const svc = yield* SessionCheckpoint.Service
        const { info, outcome } = yield* seedAndStartWriter()

        // This is the pre-existing defect the gate exists for: actor/spawn.ts
        // delivers status:"success" even when the preStop hook exhausted
        // MAX_PRE_REACT with unresolved validation errors. Nothing was
        // published, so the delta must stay uncovered.
        yield* Deferred.succeed(outcome, { status: "success" } as AgentOutcome)

        yield* Effect.sleep("500 millis")
        const after = yield* svc.lastBoundary(info.id).pipe(Effect.catch(() => Effect.succeed(undefined)))
        expect(after ?? undefined).toBeUndefined()
      }),
    ),
  )

  it.live(
    "publish record + FAILURE outcome → watermark does NOT advance",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const svc = yield* SessionCheckpoint.Service
        const { info, outcome, actorID } = yield* seedAndStartWriter()

        // Both halves are required. A publication the actor never confirmed is
        // not a committed checkpoint.
        CheckpointContext.recordPublish(info.id, actorID)
        yield* Deferred.succeed(outcome, { status: "failure", error: "boom" })

        yield* Effect.sleep("500 millis")
        const after = yield* svc.lastBoundary(info.id).pipe(Effect.catch(() => Effect.succeed(undefined)))
        expect(after ?? undefined).toBeUndefined()
      }),
    ),
  )

  it.live(
    "publish record from ANOTHER actor does not authorize this writer's advance",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const svc = yield* SessionCheckpoint.Service
        const { info, outcome } = yield* seedAndStartWriter()

        CheckpointContext.recordPublish(info.id, "some-other-writer")
        yield* Deferred.succeed(outcome, { status: "success" } as AgentOutcome)

        yield* Effect.sleep("500 millis")
        const after = yield* svc.lastBoundary(info.id).pipe(Effect.catch(() => Effect.succeed(undefined)))
        expect(after ?? undefined).toBeUndefined()
      }),
    ),
  )

  it.live(
    "boundary check is <=: a watermark already at or past the candidate covers the range, so no writer starts",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const svc = yield* SessionCheckpoint.Service
        const info = yield* seedSessionWithMessages()
        const ahead = MessageID.ascending()
        yield* setWatermark(info.id, ahead)
        const before = outcomes.length

        const status = yield* svc.tryStartCheckpointWriter({
          sessionID: info.id,
          model: { providerID: "test", modelID: "test-model" },
          promptOps: {} as never,
        })
        expect(status).toBe("skipped")
        expect(outcomes.length).toBe(before)
      }),
    ),
  )

  it.live(
    "watermark write is monotonic: a late writer success never moves it backward",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const svc = yield* SessionCheckpoint.Service
        const info = yield* seedSessionWithMessages()
        const ahead = MessageID.ascending()
        yield* setWatermark(info.id, ahead)
        // Unreconciled notes bypass the no-work skip so a writer still spawns.
        yield* Effect.promise(async () => {
          await fs.mkdir(path.dirname(notesPath(info.id)), { recursive: true })
          await fs.writeFile(notesPath(info.id), "# Session notes\n\n## [turn 1] pending\n")
        })

        const idxBefore = outcomes.length
        const started = yield* svc.tryStartCheckpointWriter({
          sessionID: info.id,
          model: { providerID: "test", modelID: "test-model" },
          promptOps: {} as never,
        })
        expect(started).toBe("started")
        const { actorID, outcome } = outcomes[idxBefore]
        CheckpointContext.recordPublish(info.id, actorID)
        yield* Deferred.succeed(outcome, { status: "success" } as AgentOutcome)

        let running = yield* svc.isWriterRunning(info.id)
        for (let i = 0; i < 50 && running; i++) {
          yield* Effect.sleep("20 millis")
          running = yield* svc.isWriterRunning(info.id)
        }
        const after = yield* svc.lastBoundary(info.id).pipe(Effect.catch(() => Effect.succeed(undefined)))
        expect(after).toBe(ahead)
      }),
    ),
  )
})
