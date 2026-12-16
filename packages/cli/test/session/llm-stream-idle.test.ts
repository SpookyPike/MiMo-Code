import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { Effect, Stream } from "effect"
import type { Agent } from "../../src/agent/agent"
import { AppRuntime } from "../../src/effect/app-runtime"
import { makeRuntime } from "../../src/effect/run-service"
import { Instance } from "../../src/project/instance"
import { Provider } from "../../src/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { MessageID, SessionID } from "../../src/session/schema"
import { MessageV2 } from "../../src/session/message-v2"
import * as SessionRetry from "../../src/session/retry"
import {
  DEFAULT_STREAM_IDLE_TIMEOUT,
  LLM,
  withStreamIdleTimeout,
} from "../../src/session/llm"
import { tmpdir } from "../fixture/fixture"

const llm = makeRuntime(LLM.Service, LLM.defaultLayer)

describe("stream idle timeout", () => {
  test("uses the 8-minute default event-progress bound", () => {
    expect(DEFAULT_STREAM_IDLE_TIMEOUT).toBe(480_000)
  })

  for (const terminal of ["tool-result", "tool-error", "tool-output-denied"] as const) {
    test(`does not time out while a tool call is outstanding (${terminal})`, async () => {
      async function* toolGap(): AsyncGenerator<{ type: string }> {
        yield { type: "tool-call" }
        await Bun.sleep(80)
        yield { type: terminal }
        yield { type: "text-delta" }
      }
      let timedOut = false
      const events = await Effect.runPromise(
        Stream.runCollect(
          withStreamIdleTimeout(Stream.fromAsyncIterable(toolGap(), (error) => error), 25, () => {
            timedOut = true
          }),
        ),
      )
      expect(timedOut).toBe(false)
      expect(Array.from(events).map((event) => event.type)).toEqual(["tool-call", terminal, "text-delta"])
    })
  }

  test("still times out during a silent gap with no outstanding tool call", async () => {
    async function* gap(): AsyncGenerator<{ type: string }> {
      yield { type: "text-delta" }
      await Bun.sleep(100)
      yield { type: "text-delta" }
    }
    const stream = withStreamIdleTimeout(Stream.fromAsyncIterable(gap(), (error) => error), 25, () => {})
    const error = await Effect.runPromise(Effect.flip(Stream.runCollect(stream)))
    expect((error as Error & { code?: string }).code).toBe("ETIMEDOUT")
  })

  test("fails with ETIMEDOUT and aborts the attempt when no event arrives", async () => {
    let aborted: unknown
    const stream = withStreamIdleTimeout(Stream.never, 20, (error) => {
      aborted = error
    })
    const error = await Effect.runPromise(Effect.flip(Stream.runDrain(stream)))

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ code: "ETIMEDOUT" })
    expect(aborted).toBe(error)

    const normalized = MessageV2.fromLiveError(error, { providerID: ProviderID.make("test") })
    expect(MessageV2.APIError.isInstance(normalized)).toBe(true)
    if (!MessageV2.APIError.isInstance(normalized)) throw new Error("expected APIError")
    expect(normalized.data.isRetryable).toBe(true)
    expect(SessionRetry.decide(normalized, "request")).toMatchObject({ retryable: true, kind: "network" })
  })

  test("resets the bound on every emitted event", async () => {
    async function* paced(): AsyncGenerator<number> {
      for (let index = 0; index < 4; index++) {
        await Bun.sleep(15)
        yield index
      }
    }
    const stream = withStreamIdleTimeout(Stream.fromAsyncIterable(paced(), (error) => error), 60, () => {
      throw new Error("must not time out")
    })
    const values = await Effect.runPromise(Stream.runCollect(stream))
    expect(values).toEqual([0, 1, 2, 3])
  })

  test("interrupts a pending read without waiting for the idle timeout", async () => {
    const reading = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<IteratorResult<string>>()
    const end = { done: true, value: undefined } as const
    let returned = false
    const source: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          reading.resolve()
          return pending.promise
        },
        return: async () => {
          returned = true
          pending.resolve(end)
          return end
        },
      }),
    }
    const controller = new AbortController()
    const stream = withStreamIdleTimeout(
      Stream.fromAsyncIterable(source, (error) => error),
      DEFAULT_STREAM_IDLE_TIMEOUT,
      () => {},
    )
    const completion = Effect.runPromiseExit(Stream.runDrain(stream), { signal: controller.signal })
    try {
      await reading.promise
      controller.abort()
      expect(await Promise.race([completion.then(() => returned), Bun.sleep(500).then(() => false)])).toBe(true)
    } finally {
      pending.resolve(end)
      await completion
    }
  })
})

describe("stream idle timeout through LLM.stream", () => {
  let server: ReturnType<typeof Bun.serve>
  let attempts = 0
  let keepAliveTimer: ReturnType<typeof setInterval> | undefined

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch() {
        attempts += 1
        const encoder = new TextEncoder()
        if (attempts === 1) {
          // Keep-alive comments keep the SSE byte stream active while emitting
          // no AI SDK event; only the event-level idle bound can catch it.
          let timer: ReturnType<typeof setInterval> | undefined
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(": keep-alive\n\n"))
              timer = setInterval(() => {
                controller.enqueue(encoder.encode(": keep-alive\n\n"))
              }, 30)
              keepAliveTimer = timer
            },
            cancel() {
              if (timer) clearInterval(timer)
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          })
        }
        const payload =
          [
            `data: ${JSON.stringify({
              id: "chatcmpl-idle",
              object: "chat.completion.chunk",
              choices: [{ delta: { role: "assistant" } }],
            })}`,
            `data: ${JSON.stringify({
              id: "chatcmpl-idle",
              object: "chat.completion.chunk",
              choices: [{ delta: { content: "ok" } }],
            })}`,
            `data: ${JSON.stringify({
              id: "chatcmpl-idle",
              object: "chat.completion.chunk",
              choices: [{ delta: {}, finish_reason: "stop" }],
            })}`,
            "data: [DONE]",
          ].join("\n\n") + "\n\n"
        return new Response(payload, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        })
      },
    })
  })

  test("retries a stream that only receives keep-alive comments", async () => {
    attempts = 0
    keepAliveTimer = undefined
    const originalSetTimeout = globalThis.setTimeout
    const delays: number[] = []
    const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      const [handler, delay, ...rest] = args
      delays.push(typeof delay === "number" ? delay : 0)
      return originalSetTimeout(handler, delay === DEFAULT_STREAM_IDLE_TIMEOUT ? 120 : delay, ...rest)
    }) as typeof setTimeout)
    try {
      await using tmp = await tmpdir({
        config: {
          enabled_providers: ["stream-idle"],
          provider: {
            "stream-idle": {
              npm: "@ai-sdk/openai-compatible",
              options: {
                apiKey: "test-key",
                baseURL: `${server.url.origin}/v1`,
                chunkTimeout: 120,
              },
              models: { "test/model": {} },
            },
          },
          retry: { network: { mode: "bounded", maxRetries: 1, initialDelayMs: 5, maxDelayMs: 5, jitterRatio: 0 } },
        },
      })

      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const providerID = ProviderID.make("stream-idle")
          const model = await AppRuntime.runPromise(
            Effect.gen(function* () {
              const provider = yield* Provider.Service
              return yield* provider.getModel(providerID, ModelID.make("test/model"))
            }),
          )
          const sessionID = SessionID.make("session-stream-idle")
          const agent = {
            name: "test",
            mode: "primary",
            options: {},
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          } satisfies Agent.Info
          const events = await llm.runPromise((svc) =>
            svc
              .stream({
                user: {
                  id: MessageID.ascending(),
                  sessionID,
                  role: "user",
                  time: { created: 1 },
                  agent: agent.name,
                  model: { providerID, modelID: model.id },
                },
                sessionID,
                model,
                agent,
                system: ["You are a helpful assistant."],
                messages: [{ role: "user", content: "Hello" }],
                tools: {},
                quietRetryDiagnostics: true,
              })
              .pipe(Stream.runCollect),
          )
          expect(attempts).toBe(2)
          expect(Array.from(events).some((event) => event.type === "text-delta")).toBe(true)
          // The idle bound stays the default even though the provider sets a
          // smaller HTTP-body chunkTimeout.
          expect(delays).toContain(DEFAULT_STREAM_IDLE_TIMEOUT)
        },
      })
    } finally {
      timerSpy.mockRestore()
    }
  }, 15_000)

  afterAll(() => {
    if (keepAliveTimer) clearInterval(keepAliveTimer)
    try {
      server?.stop(true)
    } catch {
      server?.stop()
    }
  })
})
