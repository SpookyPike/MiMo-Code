import { test, expect } from "bun:test"
import path from "path"

import { tmpdir } from "../fixture/fixture"
import { Instance } from "../../src/project/instance"
import { Provider } from "../../src/provider"
import { ProviderID, ModelID } from "../../src/provider/schema"
import { Effect } from "effect"
import { AppRuntime } from "../../src/effect/app-runtime"

async function getLanguage(providerID: string, modelID: string) {
  return AppRuntime.runPromise(
    Effect.gen(function* () {
      const provider = yield* Provider.Service
      const model = yield* provider.getModel(ProviderID.make(providerID), ModelID.make(modelID))
      return yield* provider.getLanguage(model)
    }),
  )
}

// A provider that exists only in config has no provider-ID loader, so it lands on
// `sdk.languageModel`. For @ai-sdk/openai that factory IS the Responses model, but
// for the bundled copilot SDK it is chat completions — the route that rewrites a
// system prompt into the uncacheable top-level `instructions`. `useResponsesApi`
// is the opt-in that selects the Responses factory regardless of the SDK default.
test("codex-proxy keeps the configured SDK when useResponsesApi is false", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "mimocode.json"),
        JSON.stringify({
          $schema: "https://opencode.ai/config.json",
          enabled_providers: ["codex-proxy"],
          provider: {
            "codex-proxy": {
              name: "Codex proxy",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              options: {
                apiKey: "test-key",
                baseURL: "https://example.test/v1",
                useResponsesApi: false,
              },
              models: { "gpt-6.2-sol": { tool_call: true, limit: { context: 8192, output: 2048 } } },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const language = await getLanguage("codex-proxy", "gpt-6.2-sol")
      expect(String(language.provider)).toEndWith(".chat")
      const model = await AppRuntime.runPromise(
        Effect.gen(function* () {
          const provider = yield* Provider.Service
          return yield* provider.getModel(ProviderID.make("codex-proxy"), ModelID.make("gpt-6.2-sol"))
        }),
      )
      expect(model.api.npm).toBe("@ai-sdk/openai-compatible")
    },
  })
})

test("useResponsesApi selects the Responses factory for a config-defined provider", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "mimocode.json"),
        JSON.stringify({
          $schema: "https://opencode.ai/config.json",
          enabled_providers: ["scratch-a", "scratch-b"],
          provider: {
            "scratch-a": {
              name: "Scratch Responses",
              npm: "@ai-sdk/github-copilot",
              env: [],
              options: { apiKey: "test-key", baseURL: "https://example.test/v1", useResponsesApi: true },
              models: { "gpt-6.2-sol": { tool_call: true, limit: { context: 8192, output: 2048 } } },
            },
            "scratch-b": {
              name: "Scratch Chat",
              npm: "@ai-sdk/github-copilot",
              env: [],
              options: { apiKey: "test-key", baseURL: "https://example.test/v1" },
              models: { "gpt-6.2-sol": { tool_call: true, limit: { context: 8192, output: 2048 } } },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const responses = await getLanguage("scratch-a", "gpt-6.2-sol")
      const chat = await getLanguage("scratch-b", "gpt-6.2-sol")

      expect(String(responses.provider)).toEndWith(".responses")
      expect(String(chat.provider)).toEndWith(".chat")
    },
  })
})