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
import { Database, and, eq } from "../../src/storage"
import { MessageID, SessionID } from "../../src/session/schema"
import { MessageV2 } from "../../src/session/message-v2"
import { ActorTool } from "../../src/tool/actor"
import { ActorRegistry } from "../../src/actor/registry"
import { TaskRegistry } from "../../src/task/registry"
import { ActorWaiter } from "../../src/actor/waiter"
import { Inbox } from "../../src/inbox"
import { InboxTable } from "../../src/inbox/inbox.sql"
import { ActorRegistryTable } from "../../src/actor/actor.sql"
import { Team } from "../../src/team"
import { Truncate } from "../../src/tool"
import { ToolRegistry } from "../../src/tool"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await Instance.disposeAll()
})

const inboxDeps = Layer.mergeAll(Bus.layer, ActorRegistry.defaultLayer, Session.defaultLayer)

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
    ActorWaiter.layer.pipe(Layer.provide(Bus.layer), Layer.provide(ActorRegistry.defaultLayer), Layer.provide(Session.defaultLayer)),
    Team.defaultLayer,
    SessionCheckpoint.defaultLayer,
    TaskRegistry.defaultLayer,
    Inbox.layer.pipe(Layer.provide(inboxDeps)),
  ),
)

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

describe("actor tool — send action", () => {
  it.live(
    "send to existing actor writes a row in the inbox table",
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
          description: "explore task",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        yield* registry.updateStatus(chat.id, actorID, { status: "running" })

        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute(
          {
            operation: {
              action: "send",
              to_actor_id: actorID,
              content: "hello actor",
            },
          },
          ctxFor(chat.id),
        )

        // Tool result: success shape
        const parsed = JSON.parse(result.output) as { inboxID: string; inputMessageID: string }
        expect(parsed.inboxID).toBeTruthy()
        expect(result.title).toBe(`Sent to ${actorID}`)

        // Verify row landed in inbox table for this receiver
        const rows = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select()
              .from(InboxTable)
              .where(and(eq(InboxTable.receiver_session_id, chat.id), eq(InboxTable.receiver_actor_id, actorID)))
              .all(),
          ),
        )
        expect(rows).toHaveLength(1)
        expect(rows[0].id).toBe(parsed.inboxID)
        expect(String(rows[0].input_message_id)).toBe(parsed.inputMessageID)
        expect(rows[0].content).toBeNull()
        const message = MessageV2.get({ sessionID: chat.id, messageID: rows[0].input_message_id! })
        expect(message.parts).toEqual([expect.objectContaining({ type: "text", synthetic: true, text: expect.stringContaining("hello actor") })])
      }),
    ),
  )

  it.live(
    "cross-session send to missing receiver returns structured error without throwing",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })

        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute(
          {
            operation: {
              action: "send",
              to_actor_id: "does-not-exist",
              to_session_id: SessionID.descending(),
              content: "hello nobody",
            },
          },
          ctxFor(chat.id),
        )

        // Does NOT throw — receiver-not-found is surfaced as a structured tool result
        const parsed = JSON.parse(result.output) as { inboxID: string | null; error: string }
        expect(parsed.inboxID).toBeNull()
        expect(parsed.error).toBe("receiver not found")
        expect(result.title).toContain("receiver not found")
      }),
    ),
  )

  it.live(
    "send without to_session_id defaults to current session",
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
          description: "target actor",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })

        const tool = yield* ActorTool
        const def = yield* tool.init()
        // Omit to_session_id — should default to ctx.sessionID (chat.id)
        const result = yield* def.execute(
          {
            operation: {
              action: "send",
              to_actor_id: actorID,
              content: "default session test",
            },
          },
          ctxFor(chat.id),
        )

        const parsed = JSON.parse(result.output) as { inboxID: string; inputMessageID: string }
        expect(parsed.inboxID).toBeTruthy()

        // Row is on the current session (chat.id), not some other session
        const rows = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select()
              .from(InboxTable)
              .where(and(eq(InboxTable.receiver_session_id, chat.id), eq(InboxTable.receiver_actor_id, actorID)))
              .all(),
          ),
        )
        expect(rows).toHaveLength(1)
        expect(rows[0].receiver_session_id).toBe(chat.id)
      }),
    ),
  )
})

describe("actor tool — subagent contract", () => {
  // A subagent's own session id is the parent session: subagent actors live under
  // ctx.sessionID, so "main" resolves inside it.
  const subagentCtx = (sessionID: SessionID) => ({ ...ctxFor(sessionID), agent: "general", actorID: "general-1" })

  it.live(
    "a subagent may send to main",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        // the session registers its own `main` actor on creation
        const chat = yield* sessions.create({ title: "chat" })

        const tool = yield* ActorTool
        const def = yield* tool.init()
        const result = yield* def.execute(
          { operation: { action: "send", to_actor_id: "main", content: "blocked on the missing schema" } },
          subagentCtx(chat.id),
        )

        expect(result.title).toBe("Sent to main")
        const rows = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select()
              .from(InboxTable)
              .where(and(eq(InboxTable.receiver_session_id, chat.id), eq(InboxTable.receiver_actor_id, "main")))
              .all(),
          ),
        )
        expect(rows).toHaveLength(1)
        // new accepts store the body as a user message, not in the legacy column:
        // the row plus its input message id is what the parent's loop will read.
        expect(rows[0]?.state).toBe("accepted")
        expect(rows[0]?.input_message_id).toBeTruthy()
      }),
    ),
  )

  it.live(
    "a subagent may not spawn",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        // cast: the send/list schema rejects this shape at parse time; the cast
        // drives the runtime guard, which is the second barrier.
        const exit = yield* def
          .execute(
            { operation: { action: "spawn", description: "x", prompt: "y", subagent_type: "explore" } } as any,
            subagentCtx(chat.id),
          )
          .pipe(Effect.exit)

        expect(exit._tag).toBe("Failure")
      }),
    ),
  )

  it.live(
    "a subagent may send to a sibling in its session and is rejected outside it",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "chat" })
        const sibling = yield* registry.allocateActorID(chat.id, "explore")
        yield* registry.register({
          sessionID: chat.id,
          actorID: sibling,
          mode: "subagent",
          agent: "explore",
          description: "sibling",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const toSibling = yield* def.execute(
          { operation: { action: "send", to_actor_id: sibling, content: "do you have the parser map?" } },
          subagentCtx(chat.id),
        )
        expect(toSibling.title).toBe(`Sent to ${sibling}`)
        const rows = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select()
              .from(InboxTable)
              .where(and(eq(InboxTable.receiver_session_id, chat.id), eq(InboxTable.receiver_actor_id, sibling)))
              .all(),
          ),
        )
        expect(rows).toHaveLength(1)
        expect(rows[0]?.state).toBe("accepted")
        // The receiver must be able to reply: the recorded sender is the actor id,
        // not the agent name ("general").
        expect(rows[0]?.sender_actor_id).toBe("general-1")

        // Same-session to_session_id is tolerated; a foreign session is not.
        const explicitSame = yield* def.execute(
          { operation: { action: "send", to_actor_id: sibling, to_session_id: chat.id, content: "again" } },
          subagentCtx(chat.id),
        )
        // "Success" alone would also cover the structured receiver-not-found
        // result, so assert the delivery: a second accepted row for the sibling.
        expect(explicitSame.title).toBe(`Sent to ${sibling}`)
        const delivered = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select()
              .from(InboxTable)
              .where(and(eq(InboxTable.receiver_session_id, chat.id), eq(InboxTable.receiver_actor_id, sibling)))
              .all(),
          ),
        )
        expect(delivered).toHaveLength(2)
        expect(delivered.every((row) => row.input_message_id !== null)).toBe(true)

        const toOtherSession = yield* def
          .execute(
            { operation: { action: "send", to_actor_id: "main", to_session_id: "ses_other", content: "hi" } },
            subagentCtx(chat.id),
          )
          .pipe(Effect.exit)
        expect(toOtherSession._tag).toBe("Failure")
      }),
    ),
  )

  type ListPage = {
    actors: Array<{ actor_id: string; description: string; agent: string; self: boolean }>
    total: number
    next_after?: string
  }

  // Walks `list` to exhaustion the way a model must: follow next_after until it
  // stops, collecting ids. Returns every page so a caller can assert the walk
  // parsed, stayed bounded and duplicated nothing.
  type WalkResult = { pages: ListPage[]; ids: string[] }
  const walkList = (
    def: { execute: (input: any, ctx: any) => Effect.Effect<{ output: string }, any, any> },
    ctx: any,
    options: { cursor?: string; limit?: number } = {},
  ): Effect.Effect<WalkResult, any, any> =>
    Effect.gen(function* () {
      const pages: ListPage[] = []
      const ids: string[] = []
      let cursor: string | undefined = options.cursor
      const limit = options.limit ?? 30
      for (let step = 0; step < limit; step++) {
        const result = yield* def.execute(
          { operation: { action: "list", ...(cursor !== undefined ? { after: cursor } : {}) } },
          ctx,
        )
        // The tool wrapper truncates an oversized output into unparsable text, so
        // every page has to survive JSON.parse on its own.
        const page = JSON.parse(result.output) as ListPage
        pages.push(page)
        ids.push(...page.actors.map((actor) => actor.actor_id))
        cursor = page.next_after
        if (cursor === undefined) break
      }
      return { pages, ids } satisfies WalkResult
    }) as Effect.Effect<WalkResult, any, any>

  it.live(
    "list pages a crowded session so every peer stays reachable",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "crowded" })
        const longDescription = "worker with a very long brief: " + "x".repeat(600)
        const registered: string[] = []
        yield* Effect.forEach(
          Array.from({ length: 65 }, (_, index) => index),
          (index) =>
            Effect.gen(function* () {
              const actorID = yield* registry.allocateActorID(chat.id, "explore")
              yield* registry.register({
                sessionID: chat.id,
                actorID,
                mode: "subagent",
                parentActorID: "main",
                agent: "explore",
                description: index === 64 ? longDescription : `worker ${index}`,
                contextMode: "none",
                background: true,
                lifecycle: "ephemeral",
              })
              registered.push(actorID)
            }),
          { concurrency: 1 },
        )
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const { pages, ids } = yield* walkList(def, ctxFor(chat.id))
        expect(pages[0]?.total).toBe(66) // 65 workers + main
        expect(pages[0]?.actors).toHaveLength(60)
        expect(new Set(ids).size).toBe(66)
        expect(ids).toHaveLength(66) // no duplicate across the page boundary
        expect(ids).toContain("main")
        for (const actorID of registered) expect(ids).toContain(actorID)

        // A long spawn description must not blow the per-response byte budget.
        const longest = pages.flatMap((page) => page.actors).find((actor) =>
          actor.description.startsWith("worker with a very long brief"),
        )
        expect(longest?.description.length).toBeLessThanOrEqual(160)

        // An unusable cursor is recoverable, not a silent empty page.
        const unknown = yield* def
          .execute({ operation: { action: "list", after: "no-such-actor" } }, ctxFor(chat.id))
          .pipe(Effect.exit)
        expect(unknown._tag).toBe("Failure")
      }),
    ),
  )

  it.live(
    "a peer spawned between pages does not make the walk skip or repeat one",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "growing" })
        const register = (index: number) =>
          Effect.gen(function* () {
            const actorID = yield* registry.allocateActorID(chat.id, "explore")
            yield* registry.register({
              sessionID: chat.id,
              actorID,
              mode: "subagent",
              parentActorID: "main",
              agent: "explore",
              description: `worker ${index}`,
              contextMode: "none",
              background: true,
              lifecycle: "ephemeral",
            })
            return actorID
          })
        yield* Effect.forEach(Array.from({ length: 65 }, (_, index) => index), register, { concurrency: 1 })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const first = JSON.parse(
          (yield* def.execute({ operation: { action: "list" } }, ctxFor(chat.id))).output,
        ) as ListPage
        expect(first.next_after).toBeDefined()

        // A spawn lands mid-walk. The cursor is keyed on the last row seen, so the
        // new actor must appear exactly once and no earlier row may repeat.
        const latecomer = yield* register(999)
        const rest = yield* walkList(def, ctxFor(chat.id), { cursor: first.next_after })
        const collected = [...first.actors.map((actor) => actor.actor_id), ...rest.ids]
        expect(new Set(collected).size).toBe(collected.length)
        expect(collected).toContain(latecomer)
        expect(collected).toHaveLength(67) // 65 + main + latecomer
      }),
    ),
  )

  it.live(
    "a peer spawned mid-walk at the cursor's own timestamp is still reached",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "tied" })
        const register = (index: number) =>
          Effect.gen(function* () {
            const actorID = yield* registry.allocateActorID(chat.id, "explore")
            yield* registry.register({
              sessionID: chat.id,
              actorID,
              mode: "subagent",
              parentActorID: "main",
              agent: "explore",
              description: `worker ${index}`,
              contextMode: "none",
              background: true,
              lifecycle: "ephemeral",
            })
            return actorID
          })
        // A burst spawn: every row shares one millisecond. Ordering by
        // time_created cannot page this correctly — a later insert carrying the
        // cursor's own stamp would sort behind it and never be seen.
        const tie = 1_700_000_000_000
        const ids = yield* Effect.forEach(Array.from({ length: 65 }, (_, index) => index), register, {
          concurrency: 1,
        })
        const setCreated = (actorID: string) =>
          Effect.sync(() =>
            Database.use((db) =>
              db
                .update(ActorRegistryTable)
                .set({ time_created: tie })
                .where(and(eq(ActorRegistryTable.session_id, chat.id), eq(ActorRegistryTable.actor_id, actorID)))
                .run(),
            ),
          )
        for (const actorID of ids) yield* setCreated(actorID)

        const tool = yield* ActorTool
        const def = yield* tool.init()
        const first = JSON.parse(
          (yield* def.execute({ operation: { action: "list" } }, ctxFor(chat.id))).output,
        ) as ListPage
        expect(first.actors).toHaveLength(60)
        expect(first.next_after).toBeDefined()

        const latecomer = yield* register(999)
        yield* setCreated(latecomer)

        const rest = yield* walkList(def, ctxFor(chat.id), { cursor: first.next_after })
        const collected = [...first.actors.map((actor) => actor.actor_id), ...rest.ids]
        expect(collected).toContain(latecomer)
        expect(new Set(collected).size).toBe(collected.length)
        expect(collected).toHaveLength(67) // 65 + main + latecomer
      }),
    ),
  )

  it.live(
    "list keeps every page parseable when actor rows are pathologically large",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "bulky" })
        const longAgent = "a".repeat(700)
        const controlDescription = "\u0001".repeat(200)
        const registered: string[] = []
        yield* Effect.forEach(
          Array.from({ length: 80 }, (_, index) => index),
          (index) =>
            Effect.gen(function* () {
              // A long agent type also lengthens the allocated actor_id.
              const actorType = index % 5 === 0 ? `${longAgent}${index}` : "explore"
              const actorID = yield* registry.allocateActorID(chat.id, actorType)
              yield* registry.register({
                sessionID: chat.id,
                actorID,
                mode: "subagent",
                parentActorID: "main",
                agent: actorType,
                description: controlDescription,
                contextMode: "none",
                background: true,
                lifecycle: "ephemeral",
              })
              registered.push(actorID)
            }),
          { concurrency: 1 },
        )
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const { pages, ids } = yield* walkList(def, ctxFor(chat.id), { limit: 40 })
        for (const page of pages) {
          expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(50 * 1024)
          expect(page.actors.length).toBeGreaterThan(0)
        }
        // A configured agent name cannot inflate the address a peer has to copy.
        for (const actor of pages.flatMap((page) => page.actors)) expect(actor.actor_id.length).toBeLessThanOrEqual(64)
        expect(new Set(ids).size).toBe(81) // 80 + main
        for (const actorID of registered) expect(ids).toContain(actorID)
      }),
    ),
  )

  it.live(
    "a subagent lists the session's actors and sees itself",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ActorRegistry.Service
        const chat = yield* sessions.create({ title: "chat" })
        const sibling = yield* registry.allocateActorID(chat.id, "explore")
        yield* registry.register({
          sessionID: chat.id,
          actorID: sibling,
          mode: "subagent",
          parentActorID: "main",
          agent: "explore",
          description: "sibling",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        // ctx.actorID is the caller's own actor id; main is registered by the
        // session itself, so the list carries both ends of the session.
        const result = yield* def.execute({ operation: { action: "list" } }, {
          ...subagentCtx(chat.id),
          actorID: sibling,
        })
        const actors = JSON.parse(result.output).actors as Array<{
          actor_id: string
          self: boolean
          parent_actor_id?: string
        }>
        const ids = actors.map((actor) => actor.actor_id)
        expect(ids).toContain("main")
        expect(ids).toContain(sibling)
        expect(actors.find((actor) => actor.actor_id === sibling)?.self).toBe(true)
        expect(actors.find((actor) => actor.actor_id === "main")?.self).toBe(false)
        // the parent link survives into the roster, so a worker can tell whose
        // child a peer is
        expect(actors.find((actor) => actor.actor_id === sibling)?.parent_actor_id).toBe("main")

        // A list never leaks another session's actors.
        const other = yield* sessions.create({ title: "other" })
        const otherActor = yield* registry.allocateActorID(other.id, "general")
        yield* registry.register({
          sessionID: other.id,
          actorID: otherActor,
          mode: "subagent",
          agent: "general",
          description: "elsewhere",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        const scoped = yield* def.execute({ operation: { action: "list" } }, subagentCtx(chat.id))
        expect(JSON.parse(scoped.output).actors.map((actor: { actor_id: string }) => actor.actor_id)).not.toContain(
          otherActor,
        )
      }),
    ),
  )
})
