import { expect } from "bun:test"
import { jsonSchema, type ModelMessage } from "ai"
import { Effect, Layer, Stream } from "effect"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Provider } from "../../src/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { LLM } from "../../src/session/llm"
import { MessageID, SessionID } from "../../src/session/schema"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Provider.defaultLayer, LLM.defaultLayer, CrossSpawnSpawner.defaultLayer))

it.live("routes Codex proxy Sol through stateless Responses with a stable developer prefix", () =>
  Effect.gen(function* () {
    const requests: { pathname: string; sessionID: string | null; body: Record<string, unknown> }[] = []
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          async fetch(request) {
            requests.push({
              pathname: new URL(request.url).pathname,
              sessionID: request.headers.get("session-id"),
              body: await request.json(),
            })
            return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
          },
        }),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    )
    const connection = {
      npm: "@ai-sdk/openai-compatible",
      options: { apiKey: "test-key", baseURL: new URL("/v1", server.url).href },
    }

    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const provider = yield* Provider.Service
          const llm = yield* LLM.Service
          const providerID = ProviderID.make("codex-proxy")
          const model = yield* provider.getModel(providerID, ModelID.make("sol"))
          const sessionID = SessionID.make("session-example")
          const system = ["Follow the tool policy.", "Keep replies short."]
          const first: ModelMessage[] = [{ role: "user", content: "Look up the value." }]
          const continuation: ModelMessage[] = [
            ...first,
            {
              role: "assistant",
              content: [
                {
                  type: "reasoning",
                  text: "Look it up.",
                  providerOptions: { openai: { itemId: "rs_example", reasoningEncryptedContent: "encrypted-example" } },
                },
                { type: "tool-call", toolCallId: "call_example", toolName: "lookup", input: {} },
              ],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "call_example",
                  toolName: "lookup",
                  output: { type: "text", value: "Found it." },
                },
              ],
            },
          ]
          for (const messages of [first, continuation]) {
            yield* llm
              .stream({
                model,
                sessionID,
                user: {
                  id: MessageID.ascending(),
                  sessionID,
                  role: "user",
                  time: { created: 1 },
                  agent: "test",
                  model: { providerID, modelID: model.id, variant: "low" },
                },
                agent: { name: "test", mode: "primary", options: {}, permission: [] },
                system: [],
                prebuiltSystem: system,
                messages,
                tools: { lookup: { inputSchema: jsonSchema({ type: "object", properties: {} }) } },
              })
              .pipe(Stream.runDrain)
          }

          expect(requests.map(({ pathname, sessionID }) => ({ pathname, sessionID }))).toEqual([
            { pathname: "/v1/responses", sessionID },
            { pathname: "/v1/responses", sessionID },
          ])
          const [initial, resumed] = requests.map(({ body }) => body)
          const prefix = system.map((content) => expect.objectContaining({ role: "developer", content }))
          for (const body of [initial, resumed]) {
            expect(body).toMatchObject({
              model: "gpt-6.2-sol",
              store: false,
              include: ["reasoning.encrypted_content"],
              reasoning: { effort: "low" },
              tools: [{ type: "function", name: "lookup", strict: false }],
            })
            expect(body).not.toHaveProperty("instructions")
            expect(body).not.toHaveProperty("previous_response_id")
          }
          expect(initial.input).toEqual([...prefix, expect.objectContaining({ role: "user" })])
          expect(resumed.input).toEqual([
            ...prefix,
            expect.objectContaining({ role: "user" }),
            expect.objectContaining({ type: "reasoning", encrypted_content: "encrypted-example" }),
            expect.objectContaining({ type: "function_call", call_id: "call_example" }),
            expect.objectContaining({ type: "function_call_output", call_id: "call_example", output: "Found it." }),
          ])

          for (const [providerID, modelID] of [
            ["codex-proxy", "terra"],
            ["bailian-token-plan", "test/model"],
            ["strata", "test/model"],
          ]) {
            const other = yield* provider.getModel(ProviderID.make(providerID), ModelID.make(modelID))
            expect((yield* provider.getLanguage(other)).provider).toEndWith(".chat")
          }
        }),
      {
        config: {
          enabled_providers: ["codex-proxy", "bailian-token-plan", "strata"],
          provider: {
            "codex-proxy": {
              ...connection,
              models: { sol: { id: "gpt-6.2-sol", variants: { low: {} } }, terra: { id: "gpt-6.1-terra" } },
            },
            "bailian-token-plan": { ...connection, models: { "test/model": {} } },
            strata: { ...connection, models: { "test/model": {} } },
          },
        },
      },
    )
  }),
)
