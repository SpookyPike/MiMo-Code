import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import path from "path"
import { Instance } from "../../src/project/instance"
import { Session as SessionNs } from "../../src/session"
import { aggregateWriterCacheMetrics } from "../../src/session/checkpoint"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, type SessionID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Log } from "../../src/util"

const root = path.join(__dirname, "../..")
void Log.init({ print: false })

function run<A, E>(fx: Effect.Effect<A, E, SessionNs.Service>) {
  return Effect.runPromise(fx.pipe(Effect.provide(SessionNs.defaultLayer)))
}

const svc = {
  create(input?: SessionNs.CreateInput) {
    return run(SessionNs.Service.use((s) => s.create(input)))
  },
  remove(id: SessionID) {
    return run(SessionNs.Service.use((s) => s.remove(id)))
  },
  updateMessage<T extends MessageV2.Info>(msg: T) {
    return run(SessionNs.Service.use((s) => s.updateMessage(msg)))
  },
}

async function addAssistant(
  sessionID: SessionID,
  agentID: string,
  tokens: { input: number; output: number; read: number; write: number },
) {
  const id = MessageID.ascending()
  await svc.updateMessage({
    id,
    sessionID,
    role: "assistant",
    parentID: MessageID.ascending(),
    time: { created: Date.now() },
    agent: "checkpoint-writer",
    agentID,
    mode: "build",
    modelID: ModelID.make("test"),
    providerID: ProviderID.make("test"),
    path: { cwd: "/tmp/example", root: "/tmp/example" },
    cost: 0,
    tokens: {
      input: tokens.input,
      output: tokens.output,
      reasoning: 0,
      cache: { read: tokens.read, write: tokens.write },
    },
  } as unknown as MessageV2.Info)
}

describe("aggregateWriterCacheMetrics", () => {
  test("cache hit rate divides by every admitted input token, cache writes included", async () => {
    await Instance.provide({
      directory: root,
      fn: async () => {
        const session = await svc.create({})
        // 100 ordinary + 50 write, then 900 read, then a row with no usage data
        // at all (an errored/interrupted step).
        await addAssistant(session.id, "writer-1", { input: 100, output: 5, read: 0, write: 50 })
        await addAssistant(session.id, "writer-1", { input: 0, output: 5, read: 900, write: 0 })
        await addAssistant(session.id, "writer-1", { input: 0, output: 0, read: 0, write: 0 })
        // A different actor must not leak into the slice.
        await addAssistant(session.id, "writer-2", { input: 7_000, output: 5, read: 0, write: 0 })

        const stats = await run(
          SessionNs.Service.use((sessions) => aggregateWriterCacheMetrics(sessions, session.id, "writer-1")),
        )

        expect(stats.total_input_tokens).toBe(1_050)
        expect(stats.cache_read_tokens).toBe(900)
        expect(stats.cache_write_tokens).toBe(50)
        // 900 / 1050. The old denominator dropped write tokens (900 / 1000),
        // which understated the cost of a cold prefix.
        expect(stats.cache_hit_rate).toBeCloseTo(900 / 1_050, 10)
        expect(stats.cache_hit_rate).not.toBeCloseTo(0.9, 5)
        // Usage-bearing steps stay distinguishable from assistant rows that
        // carried no billing data.
        expect(stats.num_llm_calls).toBe(3)
        expect(stats.num_usage_calls).toBe(2)
        expect(stats.num_no_usage_calls).toBe(1)

        await svc.remove(session.id)
      },
    })
  })
})