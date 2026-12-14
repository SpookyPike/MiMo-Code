import { describe, expect } from "bun:test"
import { Deferred, Effect, Layer } from "effect"
import { AppLayer } from "../../src/effect/app-runtime"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { HostModelTransport } from "../../src/provider/host-transport"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { textStopResponse, toolCallResponse } from "../lib/scripted-llm-server"

const it = testEffect(Layer.mergeAll(AppLayer, CrossSpawnSpawner.defaultLayer))

const parentModel = { providerID: ProviderID.make("test-parent"), modelID: ModelID.make("main") }
const groupModel = { providerID: ProviderID.make("test-delegate"), modelID: ModelID.make("family/worker") }
const group = "test-actor-group"
const groupRoute = "test-delegate/family/worker"

function provider(url: string, ...models: string[]) {
  return {
    npm: "@ai-sdk/openai-compatible",
    models: Object.fromEntries(
      models.map((id) => [id, { name: id, tool_call: true, limit: { context: 100_000, output: 10_000 } }]),
    ),
    options: { apiKey: "test-key", baseURL: url },
  }
}

const url = "https://example.test/v1"
const config = {
  enabled_providers: [parentModel.providerID, groupModel.providerID],
  provider: {
    [parentModel.providerID]: provider(url, parentModel.modelID, "fallback"),
    [groupModel.providerID]: provider(url, groupModel.modelID),
  },
  // An accidental default fallback must not satisfy either receipt assertion.
  model: "test-parent/fallback",
  model_groups: { [group]: groupRoute },
  agent: { general: { completionGate: false } },
}

const childPrompt = "ACTOR-RECEIPT-CHILD: Report that the check is complete."
const task = { description: "Check the receipt fixture", prompt: childPrompt, subagent_type: "general" }

describe("persisted actor model receipt", () => {
  for (const { name, operation, expected, configuredModel } of [
    {
      name: "spawn with no model records the parent turn's route",
      operation: { action: "spawn", ...task },
      expected: parentModel,
    },
    {
      name: "run with a group records the resolved route without rewriting the alias",
      operation: { action: "run", model: group, ...task },
      expected: groupModel,
    },
    {
      name: "explicit spawn override wins over the configured agent model across tool steps",
      operation: { action: "spawn", model: groupRoute, ...task },
      expected: groupModel,
      configuredModel: "test-parent/fallback",
    },
  ]) {
    it.live(name, () =>
      provideTmpdirInstance(
        () =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const prompt = yield* SessionPrompt.Service
            const parent = yield* sessions.create({
              title: "Actor receipt fixture",
              permission: [{ permission: "*", pattern: "*", action: "allow" }],
            })
            const input = { operation }
            const childModels: unknown[] = []
            const childContinuation = yield* Deferred.make<void>()
            let parentCalls = 0
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                HostModelTransport.set({
                  userMessage() {},
                  modelCall: (_scope, next) => next(),
                  async request(url, init) {
                    if (typeof url !== "string") throw new Error("Expected an SDK request URL")
                    const request = new Request(url, init as RequestInit)
                    const body: { model?: unknown; messages?: { role: string; content: unknown }[] } =
                      await request.json()
                    const isChild =
                      Array.isArray(body.messages) &&
                      body.messages.some(
                        (message) => message.role === "user" && JSON.stringify(message.content).includes(childPrompt),
                      )
                    if (isChild) {
                      childModels.push(body.model)
                      if (childModels.length === 2) Deferred.doneUnsafe(childContinuation, Effect.void)
                    }
                    const events = isChild
                      ? configuredModel && childModels.length === 1
                        ? toolCallResponse({
                            id: "call_read",
                            name: "read",
                            args: JSON.stringify({ file_path: "mimocode.json" }),
                          })
                        : textStopResponse("Child check complete.")
                      : parentCalls++ === 0
                        ? toolCallResponse({ id: "call_actor", name: "actor", args: JSON.stringify(input) })
                        : textStopResponse("Parent check complete.")
                    return new Response(events.join(""), { headers: { "content-type": "text/event-stream" } })
                  },
                }),
              ),
              () => Effect.sync(() => HostModelTransport.set(undefined)),
            )

            yield* prompt.prompt({
              sessionID: parent.id,
              agent: "build",
              model: parentModel,
              parts: [{ type: "text", text: "Delegate a receipt check." }],
            })

            // Read the recorded tool part from SQLite, not from the prompt result.
            const messages = yield* sessions.messages({ sessionID: parent.id, agentID: "main" })
            const part = messages
              .flatMap((message) => message.parts)
              .find((part) => part.type === "tool" && part.tool === "actor")
            expect(part).toMatchObject({ state: { status: "completed" } })
            if (part?.type !== "tool" || part.state.status !== "completed") return
            expect(part.state.input).toStrictEqual(input)
            expect(part.state.metadata).toMatchObject({ sessionId: parent.id, actorId: expect.any(String) })
            expect(part.state.metadata.model).toEqual(expected)
            if (configuredModel) {
              yield* Deferred.await(childContinuation).pipe(Effect.timeout("5 seconds"))
              expect(childModels).toEqual([expected.modelID, expected.modelID])
            }
          }),
        {
          config: configuredModel
            ? { ...config, agent: { general: { ...config.agent.general, model: configuredModel } } }
            : config,
        },
      ),
    )
  }
})
