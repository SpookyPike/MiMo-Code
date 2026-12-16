import { afterEach, describe, expect, test } from "bun:test"
import { Deferred, Effect, Layer } from "effect"
import path from "path"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { InboxController } from "../../src/inbox"
import { spawnRef } from "../../src/actor/spawn-ref"
import type { AgentOutcome } from "../../src/actor/spawn"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import type { MessageV2 } from "../../src/session/message-v2"
import { tmpdir } from "../fixture/fixture"
import { textStopResponse, toolCallsResponse } from "../lib/scripted-llm-server"
import { Log } from "../../src/util"

void Log.init({ print: false })

const ref = {
  providerID: ProviderID.make("alibaba"),
  modelID: ModelID.make("qwen-plus"),
}

afterEach(async () => {
  await Instance.disposeAll()
})

function run<A, E>(fx: Effect.Effect<A, E, SessionPrompt.Service | Session.Service>) {
  return Effect.runPromise(
    fx.pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(SessionPrompt.defaultLayer, Session.defaultLayer, InboxController.defaultLayer)),
    ),
  )
}

type ServerStep = { lines: string[] } | { status: number; body: unknown }

/**
 * OpenAI-compatible mock: streams scripted SSE lines or answers with a JSON
 * error. Repeats the last step once exhausted.
 */
function startLLM(steps: ServerStep[]) {
  let calls = 0
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
      const step = steps[Math.min(calls, steps.length - 1)]!
      calls++
      if ("body" in step) {
        return new Response(JSON.stringify(step.body), {
          status: step.status,
          headers: { "Content-Type": "application/json" },
        })
      }
      const encoder = new TextEncoder()
      return new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            for (const line of step.lines) ctrl.enqueue(encoder.encode(line))
            ctrl.close()
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      )
    },
  })
  return {
    origin: server.url.origin,
    get calls() {
      return calls
    },
    stop: () => server.stop(true),
  }
}

function mimocodeConfig(baseURL: string, maxContext = 40_000) {
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    enabled_providers: ["alibaba"],
    provider: { alibaba: { options: { apiKey: "test-key", baseURL: `${baseURL}/v1` } } },
    agent: { build: { model: "alibaba/qwen-plus" } },
    compaction: { reserved: 100, max_context: maxContext },
    checkpoint: { thresholds: [], reserved: 100 },
  })
}

type SpawnImpl = NonNullable<typeof spawnRef.current>

function withSpawnRef<T>(impl: SpawnImpl | undefined, body: () => Promise<T>): Promise<T> {
  const prev = spawnRef.current
  spawnRef.current = impl
  return body().finally(() => {
    spawnRef.current = prev
  })
}

/** A writer that starts and never settles — keeps the turn non-blocking. */
function hangingWriter(): SpawnImpl {
  let counter = 0
  return {
    spawn: (input) =>
      Effect.gen(function* () {
        counter += 1
        const outcome = yield* Deferred.make<AgentOutcome>()
        return { actorID: `${input.agentType}-${counter}`, sessionID: input.sessionID, outcome }
      }),
    cancel: () => Effect.void,
    getForkContext: () => Effect.succeed(undefined),
  } as SpawnImpl
}

/**
 * Seed a lane whose previous compaction left no headroom: the first
 * post-compaction step admitted 50k tokens against a 36k trigger, and no
 * genuine user material arrived since. The trailing synthetic continuation
 * makes the lane resumable without resetting the no-progress verdict.
 */
function seedNoProgressLane(sessionID: SessionID, sessions: Session.Interface, agentID = "main") {
  return Effect.gen(function* () {
    const base = Date.now() - 10_000
    const userId = MessageID.ascending()
    const boundaryId = MessageID.ascending()
    const summaryId = MessageID.ascending()
    const stepId = MessageID.ascending()
    const continueId = MessageID.ascending()
    const model = { providerID: ref.providerID, modelID: ref.modelID }
    yield* sessions.updateMessage({
      id: userId,
      role: "user",
      sessionID,
      agentID,
      agent: "build",
      model,
      time: { created: base },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: userId,
      sessionID,
      type: "text",
      text: "original task",
    })
    yield* sessions.updateMessage({
      id: boundaryId,
      role: "user",
      sessionID,
      agentID,
      agent: "build",
      model,
      time: { created: base + 1000 },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: boundaryId,
      sessionID,
      type: "compaction",
      auto: true,
      overflow: true,
      projection: {
        version: 1,
        summary_message_id: summaryId,
        summary: "<conversation-summary>earlier turns</conversation-summary>",
        trigger: "provider-overflow",
      },
    })
    yield* sessions.updateMessage({
      id: summaryId,
      role: "assistant",
      sessionID,
      parentID: boundaryId,
      agentID,
      agent: "build",
      mode: "build",
      modelID: ref.modelID,
      providerID: ref.providerID,
      path: { cwd: "/tmp/example", root: "/tmp/example" },
      cost: 0,
      summary: true,
      finish: "stop",
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: base + 2000, completed: base + 2000 },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: summaryId,
      sessionID,
      type: "text",
      text: "summary text",
    })
    yield* sessions.updateMessage({
      id: stepId,
      role: "assistant",
      sessionID,
      parentID: boundaryId,
      agentID,
      agent: "build",
      mode: "build",
      modelID: ref.modelID,
      providerID: ref.providerID,
      path: { cwd: "/tmp/example", root: "/tmp/example" },
      cost: 0,
      finish: "tool-calls",
      tokens: { total: 50_000, input: 50_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: base + 3000, completed: base + 3000 },
    })
    yield* sessions.updateMessage({
      id: continueId,
      role: "user",
      sessionID,
      agentID,
      agent: "build",
      model,
      time: { created: base + 4000 },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: continueId,
      sessionID,
      type: "text",
      synthetic: true,
      metadata: { compaction_continue: true },
      text: "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.",
    })
  })
}

function withCheckpointDisabled<T>(body: () => Promise<T>): Promise<T> {
  const previous = process.env.MIMOCODE_DISABLE_CHECKPOINT
  process.env.MIMOCODE_DISABLE_CHECKPOINT = "1"
  return body().finally(() => {
    if (previous === undefined) delete process.env.MIMOCODE_DISABLE_CHECKPOINT
    else process.env.MIMOCODE_DISABLE_CHECKPOINT = previous
  })
}

function compactionParts(messages: { parts: MessageV2.Part[] }[]) {
  return messages.flatMap((message) => message.parts.filter((part) => part.type === "compaction"))
}

function finalAssistant(messages: MessageV2.WithParts[]) {
  const last = messages.findLast(
    (message): message is MessageV2.WithParts & { info: MessageV2.Assistant } => message.info.role === "assistant",
  )
  if (!last) throw new Error("no assistant message")
  return last
}

describe("post-step overflow classification", () => {
  test(
    "threshold overflow with a pending writer ends a finished reply without compacting",
    async () => {
      const llm = startLLM([{ lines: textStopResponse("finished reply", { promptTokens: 50_000 }) }])
      try {
        await using tmp = await tmpdir({
          git: true,
          init: (dir) => Bun.write(path.join(dir, "mimocode.json"), mimocodeConfig(llm.origin)),
        })
        await withSpawnRef(hangingWriter(), () =>
          Instance.provide({
            directory: tmp.path,
            fn: () =>
              run(
                Effect.gen(function* () {
                  const prompt = yield* SessionPrompt.Service
                  const sessions = yield* Session.Service
                  const info = yield* sessions.create({ title: "threshold-writer-pending-finished" })
                  const result = yield* prompt.prompt({
                    sessionID: info.id,
                    agent: "build",
                    parts: [{ type: "text", text: "reply over the window" }],
                  })
                  expect(llm.calls).toBe(1)
                  const messages = yield* sessions.messages({ sessionID: info.id })
                  expect(compactionParts(messages)).toHaveLength(0)
                  const last = finalAssistant(messages)
                  expect(last.info.id).toBe(result.info.id)
                  expect(last.info.error).toBeUndefined()
                  expect(last.parts.some((part) => part.type === "text" && part.text === "finished reply")).toBe(true)
                }),
              ),
          }),
        )
      } finally {
        llm.stop()
      }
    },
    { timeout: 60_000 },
  )

  test(
    "threshold overflow with a pending writer keeps a continuing tool step alive",
    async () => {
      const llm = startLLM([
        {
          lines: toolCallsResponse(
            [{ id: "call_glob", name: "glob", args: JSON.stringify({ pattern: "*.txt" }) }],
            { promptTokens: 50_000 },
          ),
        },
        { lines: textStopResponse("done after tool", { promptTokens: 1_000 }) },
      ])
      try {
        await using tmp = await tmpdir({
          git: true,
          init: (dir) => Bun.write(path.join(dir, "mimocode.json"), mimocodeConfig(llm.origin)),
        })
        await withSpawnRef(hangingWriter(), () =>
          Instance.provide({
            directory: tmp.path,
            fn: () =>
              run(
                Effect.gen(function* () {
                  const prompt = yield* SessionPrompt.Service
                  const sessions = yield* Session.Service
                  const info = yield* sessions.create({ title: "threshold-writer-pending-continue" })
                  yield* prompt.prompt({
                    sessionID: info.id,
                    agent: "build",
                    parts: [{ type: "text", text: "call a tool over the window" }],
                  })
                  // The continuing step must not break with unconsumed tool
                  // results: the next model call consumed them.
                  expect(llm.calls).toBe(2)
                  const messages = yield* sessions.messages({ sessionID: info.id })
                  expect(compactionParts(messages)).toHaveLength(0)
                  const tool = messages
                    .flatMap((message) => message.parts)
                    .find((part) => part.type === "tool" && part.tool === "glob")
                  expect(tool?.type === "tool" && tool.state.status).toBe("completed")
                  const last = finalAssistant(messages)
                  expect(last.info.error).toBeUndefined()
                  expect(last.parts.some((part) => part.type === "text" && part.text === "done after tool")).toBe(true)
                }),
              ),
          }),
        )
      } finally {
        llm.stop()
      }
    },
    { timeout: 60_000 },
  )

  test(
    "soft threshold overflow with no progress neither compacts nor fails the step",
    async () => {
      await withCheckpointDisabled(async () => {
        const llm = startLLM([{ lines: textStopResponse("soft step reply", { promptTokens: 50_000 }) }])
        try {
          await using tmp = await tmpdir({
            git: true,
            init: (dir) => Bun.write(path.join(dir, "mimocode.json"), mimocodeConfig(llm.origin)),
          })
          await Instance.provide({
            directory: tmp.path,
            fn: () =>
              run(
                Effect.gen(function* () {
                  const prompt = yield* SessionPrompt.Service
                  const sessions = yield* Session.Service
                  const info = yield* sessions.create({ title: "soft-no-progress" })
                  yield* seedNoProgressLane(info.id, sessions)
                  const result = yield* prompt.loop({ sessionID: info.id })
                  expect(llm.calls).toBe(1)
                  const messages = yield* sessions.messages({ sessionID: info.id })
                  // Only the seeded boundary remains — no fixed-point compaction.
                  expect(compactionParts(messages)).toHaveLength(1)
                  const last = finalAssistant(messages)
                  expect(last.info.id).toBe(result.info.id)
                  expect(last.info.error).toBeUndefined()
                  expect(last.parts.some((part) => part.type === "text" && part.text === "soft step reply")).toBe(true)
                }),
              ),
          })
        } finally {
          llm.stop()
        }
      })
    },
    { timeout: 60_000 },
  )

  test(
    "hard provider overflow with no progress persists the ContextOverflowError",
    async () => {
      await withCheckpointDisabled(async () => {
        const llm = startLLM([
          {
            status: 400,
            body: { type: "error", error: { code: "context_length_exceeded", message: "context length exceeded" } },
          },
        ])
        try {
          await using tmp = await tmpdir({
            git: true,
            init: (dir) => Bun.write(path.join(dir, "mimocode.json"), mimocodeConfig(llm.origin)),
          })
          await Instance.provide({
            directory: tmp.path,
            fn: () =>
              run(
                Effect.gen(function* () {
                  const prompt = yield* SessionPrompt.Service
                  const sessions = yield* Session.Service
                  const info = yield* sessions.create({ title: "hard-no-progress" })
                  yield* seedNoProgressLane(info.id, sessions)
                  const result = yield* prompt.loop({ sessionID: info.id })
                  expect(llm.calls).toBe(1)
                  const messages = yield* sessions.messages({ sessionID: info.id })
                  expect(compactionParts(messages)).toHaveLength(1)
                  const last = finalAssistant(messages)
                  expect(last.info.id).toBe(result.info.id)
                  // Persisted, not just published: the actor reports failure.
                  expect(last.info.error?.name).toBe("ContextOverflowError")
                }),
              ),
          })
        } finally {
          llm.stop()
        }
      })
    },
    { timeout: 60_000 },
  )

  test(
    "soft threshold overflow on a no-progress subagent lane does not compact or fail the step",
    async () => {
      await withCheckpointDisabled(async () => {
        const llm = startLLM([{ lines: textStopResponse("sub soft reply", { promptTokens: 50_000 }) }])
        try {
          await using tmp = await tmpdir({
            git: true,
            init: (dir) => Bun.write(path.join(dir, "mimocode.json"), mimocodeConfig(llm.origin)),
          })
          await Instance.provide({
            directory: tmp.path,
            fn: () =>
              run(
                Effect.gen(function* () {
                  const prompt = yield* SessionPrompt.Service
                  const sessions = yield* Session.Service
                  const info = yield* sessions.create({ title: "subagent-soft-no-progress" })
                  yield* seedNoProgressLane(info.id, sessions, "sub-1")
                  const result = yield* prompt.loop({ sessionID: info.id, agentID: "sub-1" })
                  expect(llm.calls).toBe(1)
                  const messages = yield* sessions.messages({ sessionID: info.id, agentID: "sub-1" })
                  // Only the seeded boundary remains — no fixed-point compaction.
                  expect(compactionParts(messages)).toHaveLength(1)
                  const last = finalAssistant(messages)
                  expect(last.info.id).toBe(result.info.id)
                  expect(last.info.error).toBeUndefined()
                  expect(last.parts.some((part) => part.type === "text" && part.text === "sub soft reply")).toBe(true)
                }),
              ),
          })
        } finally {
          llm.stop()
        }
      })
    },
    { timeout: 60_000 },
  )
})
