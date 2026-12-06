import { ActorExecution } from "../../src/actor/execution"
import { afterEach, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Provider } from "../../src/provider"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionCheckpoint } from "../../src/session/checkpoint"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"
import type { MessageV2 } from "../../src/session/message-v2"
import { ProviderID, ModelID } from "../../src/provider/schema"
import { InboxController } from "../../src/inbox"
import { terminalReceiptKey } from "../../src/actor/notification"
import { ActorTool } from "../../src/tool/actor"
import { ActorRegistry } from "../../src/actor/registry"
import { TaskRegistry } from "../../src/task/registry"
import { ActorWaiter } from "../../src/actor/waiter"
import { Team } from "../../src/team"
import { Truncate } from "../../src/tool"
import { ToolRegistry } from "../../src/tool"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await Instance.disposeAll()
})

const it = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    Bus.layer,
    Config.defaultLayer,
    Provider.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Session.defaultLayer,
    Truncate.defaultLayer,
    ToolRegistry.defaultLayer,
    ActorRegistry.defaultLayer,
    ActorWaiter.layer.pipe(
      Layer.provide(Bus.layer),
      Layer.provide(ActorRegistry.defaultLayer),
      Layer.provide(Session.defaultLayer),
    ),
    Team.defaultLayer,
    SessionCheckpoint.defaultLayer,
    TaskRegistry.defaultLayer,
    InboxController.defaultLayer,
  ),
)

interface StatusResponse {
  status: "pending" | "running" | "idle" | "completed" | "failed" | "cancelled" | "unknown"
  executionState?: string
  actor_id: string
  description?: string
  agent?: string
  background?: boolean
  turnCount?: number
  lastTurnTime?: number
  error?: string
  time?: { created: number; updated: number; completed?: number }
  delivery?: {
    status: "admitted" | "unverified" | "pending" | "not_applicable"
    receiptID?: string
    inputMessageID?: string
    admission?: string
    consumed?: boolean
    outcome?: string
    reason?: string
  }
}

function parseOutput(output: string): StatusResponse {
  return JSON.parse(output) as StatusResponse
}

function ctxFor(sessionID: SessionID) {
  return {
    sessionID,
    messageID: MessageID.ascending(),
    agent: "build",
    abort: new AbortController().signal,
    extra: {},
    messages: [],
    metadata: () => Effect.void,
    ask: () => Effect.void,
  }
}

describe("actor tool — status action", () => {
  for (const [outcome, state] of [
    ["success", "completed"],
    ["failure", "failed"],
    ["cancelled", "cancelled"],
  ] as const) {
    it.live(
      `status and wait distinguish ${state} from an interrupted actor`,
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const registry = yield* ActorRegistry.Service
          const chat = yield* sessions.create({ title: "Outcome query" })
          yield* registry.register({
            sessionID: chat.id,
            actorID: "explore-1",
            mode: "subagent",
            agent: "explore",
            description: "Outcome fixture",
            contextMode: "none",
            background: true,
            lifecycle: "ephemeral",
          })
          yield* registry.updateStatus(chat.id, "explore-1", { status: "idle", lastOutcome: outcome })
          const tool = yield* ActorTool
          const def = yield* tool.init()
          for (const action of ["status", "wait"] as const) {
            const result = yield* def.execute({ operation: { action, actor_id: "explore-1" } }, ctxFor(chat.id))
            expect(JSON.parse(result.output)).toMatchObject({ executionState: state, lastOutcome: outcome })
          }
          const executions = yield* ActorExecution.Service
          const execution = yield* executions.reserve(chat.id, "explore-1")
          const running = yield* def.execute(
            { operation: { action: "status", actor_id: "explore-1" } },
            ctxFor(chat.id),
          )
          expect(JSON.parse(running.output)).toMatchObject({ executionState: "running", executionActive: true })
          yield* executions.release(execution)
        }),
      ),
    )
  }

  for (const storedStatus of ["pending", "running"] as const) {
    it.live(
      `restarted ${storedStatus} actor is idle for status and wait without rewriting history`,
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const registry = yield* ActorRegistry.Service
          const chat = yield* sessions.create({ title: "restart query" })
          yield* registry.register({
            sessionID: chat.id,
            actorID: "explore-1",
            mode: "subagent",
            agent: "explore",
            description: "Interrupted work",
            contextMode: "none",
            background: true,
            lifecycle: "ephemeral",
          })
          yield* registry.updateStatus(chat.id, "explore-1", { status: storedStatus })
          const before = yield* registry.get(chat.id, "explore-1")
          const tool = yield* ActorTool
          const def = yield* tool.init()
          for (const action of ["status", "wait"] as const) {
            const result = yield* def.execute(
              { operation: { action, actor_id: "explore-1", ...(action === "wait" ? { timeout_ms: 1 } : {}) } },
              ctxFor(chat.id),
            )
            expect(JSON.parse(result.output)).toMatchObject({
              status: "idle",
              executionActive: false,
              executionState: "stopped",
              actor_id: "explore-1",
            })
            expect(JSON.parse(result.output).lastOutcome).toBeUndefined()
          }
          expect(yield* registry.get(chat.id, "explore-1")).toEqual(before)
        }),
      ),
    )
  }

  it.live(
    "status on unknown actor_id returns { status: 'unknown' }",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "status",
              actor_id: "ses_never_existed",
            },
          },
          ctxFor(chat.id),
        )

        const snap = parseOutput(result.output)
        expect(snap.status).toBe("unknown")
        expect(snap.actor_id).toBe("ses_never_existed")
      }),
    ),
  )

  it.live(
    "status requires actor_id — missing actor_id fails",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def
          .execute(
            // cast: the schema rejects this shape at parse time; the cast is the
            // only way to drive that failure path through tool.execute() in tests.
            {
              operation: {
                action: "status",
              },
            } as any,
            ctxFor(chat.id),
          )
          .pipe(Effect.exit)

        expect(result._tag).toBe("Failure")
      }),
    ),
  )

  it.live(
    "status on running task returns { status: 'running', turnCount, lastTurnTime, description, agent, background, time }",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "chat" })
        // Subagent under chat: actorID is `general-1`, sessionID is the parent's.
        const actorID = yield* registry.allocateActorID(chat.id, "general")
        yield* registry.register({
          sessionID: chat.id,
          actorID,
          mode: "subagent",
          agent: "general",
          description: "inspect bug",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        yield* registry.updateStatus(chat.id, actorID, { status: "running" })

        const executions = yield* ActorExecution.Service
        const execution = yield* executions.reserve(chat.id, actorID)
        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute(
          {
            operation: {
              action: "status",
              actor_id: actorID,
            },
          },
          ctxFor(chat.id),
        )

        yield* executions.release(execution)
        const snap = parseOutput(result.output)
        expect(snap.status).toBe("running")
        expect(snap.executionState).toBe("running")
        expect(snap.actor_id).toBe(actorID)
        expect(snap.description).toBe("inspect bug")
        expect(snap.agent).toBe("general")
        expect(snap.background).toBe(true)
        expect(snap.turnCount).toBe(0)
        expect(typeof snap.lastTurnTime).toBe("number")
        expect(snap.time).toBeDefined()
        expect(snap.time?.created).toBeGreaterThan(0)
      }),
    ),
  )

  it.live(
    "status on completed task returns { status: 'completed', time.completed set }",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "chat" })
        const actorID = yield* registry.allocateActorID(chat.id, "general")
        yield* registry.register({
          sessionID: chat.id,
          actorID,
          mode: "subagent",
          agent: "general",
          description: "done task",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        yield* registry.updateStatus(chat.id, actorID, { status: "idle", lastOutcome: "success" })

        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute(
          {
            operation: {
              action: "status",
              actor_id: actorID,
            },
          },
          ctxFor(chat.id),
        )

        const snap = parseOutput(result.output)
        expect(snap.status).toBe("idle")
        expect(snap.time?.completed).toBeGreaterThan(0)
        expect(snap.executionState).toBe("completed")
      }),
    ),
  )

  it.live(
    "status on failed task returns { status: 'failed', error }",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "chat" })
        const actorID = yield* registry.allocateActorID(chat.id, "general")
        yield* registry.register({
          sessionID: chat.id,
          actorID,
          mode: "subagent",
          agent: "general",
          description: "bad task",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        yield* registry.updateStatus(chat.id, actorID, {
          status: "idle",
          lastOutcome: "failure",
          lastError: "network unreachable",
        })

        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute(
          {
            operation: {
              action: "status",
              actor_id: actorID,
            },
          },
          ctxFor(chat.id),
        )

        const snap = parseOutput(result.output)
        expect(snap.status).toBe("idle")
        expect(snap.error).toBe("network unreachable")
        expect(snap.executionState).toBe("failed")
      }),
    ),
  )

  it.live(
    "status on subagent of another session returns 'unknown' (parent ownership boundary)",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chatA = yield* sessions.create({ title: "chatA" })
        const chatB = yield* sessions.create({ title: "chatB" })
        const actorID = yield* registry.allocateActorID(chatA.id, "general")
        yield* registry.register({
          sessionID: chatA.id,
          actorID,
          mode: "subagent",
          agent: "general",
          description: "A's task",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        yield* registry.updateStatus(chatA.id, actorID, { status: "running" })

        // chatB queries chatA's subagent. Subagent lookup is keyed by
        // (ctx.sessionID, actorID), so the row under chatA is invisible to
        // chatB and the tool reports 'unknown' — preserving the
        // can-only-reap-own-children boundary.
        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute(
          {
            operation: {
              action: "status",
              actor_id: actorID,
            },
          },
          ctxFor(chatB.id),
        )

        const snap = parseOutput(result.output)
        expect(snap.status).toBe("unknown")
        expect(snap.actor_id).toBe(actorID)
        expect(snap.description).toBeUndefined()
      }),
    ),
  )

  // Plan 3 / item 3: the status projection carries the receipt for the
  // execution that settled — ids and admission state, never the report body.
  it.live("status projects the receipt of the settled execution", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const controller = yield* InboxController.Service
        const chat = yield* sessions.create({ title: "receipt admitted" })
        const actorID = yield* registry.allocateActorID(chat.id, "general")
        yield* registry.register({
          sessionID: chat.id,
          actorID,
          mode: "subagent",
          agent: "general",
          description: "reported task",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        const resultMessageID = MessageID.ascending()
        yield* registry.updateStatus(chat.id, actorID, {
          status: "idle",
          lastOutcome: "success",
          resultMessageID,
        })
        const messageID = MessageID.ascending()
        const message: MessageV2.User = {
          id: messageID,
          sessionID: chat.id,
          agentID: "main",
          role: "user",
          time: { created: Date.now() },
          agent: "build",
          model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model") },
        }
        const receipt = yield* controller.accept(
          {
            lane: { sessionID: chat.id, agentID: "main" },
            message,
            parts: [
              {
                id: PartID.ascending(),
                messageID,
                sessionID: chat.id,
                type: "text",
                text: "REPORT BODY THAT MUST NOT BE COPIED",
              },
            ] as MessageV2.Part[],
            type: "actor_notification",
            senderSessionID: chat.id,
            senderActorID: actorID,
            idempotencyKey: terminalReceiptKey({ sessionID: chat.id, actorID, resultMessageID }),
          },
          { deferKick: true },
        )

        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute({ operation: { action: "status", actor_id: actorID } }, ctxFor(chat.id))
        const snap = parseOutput(result.output)
        expect(snap.delivery).toMatchObject({
          status: "admitted",
          receiptID: receipt.id,
          inputMessageID: messageID,
          admission: "accepted",
          consumed: false,
        })
        expect(result.output).not.toContain("REPORT BODY THAT MUST NOT BE COPIED")
      }),
    ),
  )

  it.live("status says unverified when no receipt survives for the execution", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "receipt expired" })
        const actorID = yield* registry.allocateActorID(chat.id, "general")
        yield* registry.register({
          sessionID: chat.id,
          actorID,
          mode: "subagent",
          agent: "general",
          description: "expired receipt",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        yield* registry.updateStatus(chat.id, actorID, {
          status: "idle",
          lastOutcome: "success",
          resultMessageID: MessageID.ascending(),
        })

        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute({ operation: { action: "status", actor_id: actorID } }, ctxFor(chat.id))
        const snap = parseOutput(result.output)
        expect(snap.delivery?.status).toBe("unverified")
        expect(snap.delivery?.receiptID).toBeUndefined()
        expect(snap.delivery?.reason).toContain("expired")
      }),
    ),
  )

  it.live("status names a receiver that does not exist instead of implying delivery", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "receipt missing receiver" })
        const actorID = yield* registry.allocateActorID(chat.id, "general")
        yield* registry.register({
          sessionID: chat.id,
          actorID,
          mode: "subagent",
          parentActorID: "missing-parent",
          agent: "general",
          description: "orphaned report",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        yield* registry.updateStatus(chat.id, actorID, {
          status: "idle",
          lastOutcome: "success",
          resultMessageID: MessageID.ascending(),
        })

        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute({ operation: { action: "status", actor_id: actorID } }, ctxFor(chat.id))
        const snap = parseOutput(result.output)
        expect(snap.delivery?.status).toBe("unverified")
        expect(snap.delivery?.reason).toContain("missing-parent")
      }),
    ),
  )

  it.live("orphan_outcome_is_visible: an expired execution keeps its causal error and claims no delivery", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "receipt orphan" })
        const actorID = yield* registry.allocateActorID(chat.id, "general")
        yield* registry.register({
          sessionID: chat.id,
          actorID,
          mode: "subagent",
          agent: "general",
          description: "crashed task",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        const settled = yield* registry.failOrphan(
          chat.id,
          actorID,
          "Subagent execution ended without a terminal outcome; no active execution remains.",
          () => true,
        )
        expect(settled).toBe("failed")

        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute({ operation: { action: "status", actor_id: actorID } }, ctxFor(chat.id))
        const snap = parseOutput(result.output)
        expect(snap.executionState).toBe("failed")
        expect(snap.error).toContain("no active execution remains")
        expect(snap.delivery?.status).toBe("unverified")
      }),
    ),
  )

  it.live("status reports no delivery obligation for a foreground actor", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "foreground main" })
        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute({ operation: { action: "status", actor_id: "main" } }, ctxFor(chat.id))
        const snap = parseOutput(result.output)
        expect(snap.delivery?.status).toBe("not_applicable")
      }),
    ),
  )
})
