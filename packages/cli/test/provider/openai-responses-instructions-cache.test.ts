import { describe, expect, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createOpenaiCompatible } from "../../src/provider/sdk/copilot/copilot-provider"

// GPT-6.2 never caches the top-level Responses `instructions` field
// (openai/codex#62312), so a reusable system prompt sent there must lead `input`
// as a `developer` message instead. These fixtures pin this adapter's outgoing
// payload shape. The field arrives as the `instructions` provider option, which
// is what `session/llm.ts` sets for the openai-oauth flow; a system message in
// the prompt already reaches `input` through systemMessageMode "developer".
// Note: the openai-oauth provider resolves to the upstream @ai-sdk/openai
// Responses model, not this adapter, so this guard covers providers routed
// through the bundled copilot SDK (npm @ai-sdk/github-copilot, or a config
// provider with `useResponsesApi`) plus any plugin that sets the option.

const SYSTEM = "# System\n\nYou are a coding agent. Work only inside the repository."
const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "run it" }] }]

function response(output: unknown[]) {
  return {
    id: "resp_instructions",
    object: "response",
    created_at: 1_755_000_000,
    status: "completed",
    model: "gpt-6.2-sol",
    output,
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    incomplete_details: null,
    service_tier: null,
  }
}

async function capture(modelId: string, providerOptions: Record<string, string> = {}) {
  const bodies: any[] = []
  const provider = createOpenaiCompatible({
    name: "openai",
    baseURL: "https://example.test/v1",
    fetch: Object.assign(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        return Response.json(response([]))
      },
      { preconnect: fetch.preconnect },
    ),
  })
  await provider.responses(modelId).doGenerate({ prompt, providerOptions: { openai: providerOptions } })
  return bodies[0]
}

describe("Responses instructions cache shape", () => {
  test("provider-option instructions lead input as a developer item", async () => {
    const body = await capture("gpt-6.2-sol", { instructions: SYSTEM })

    expect(body.instructions).toBeUndefined()
    expect(body.input[0]).toEqual({ role: "developer", content: SYSTEM })
    expect(body.input[1]).toMatchObject({ role: "user" })
  })

  test("the leading developer message is byte-identical across steps", async () => {
    const first = await capture("gpt-6.2-sol", { instructions: SYSTEM })
    const second = await capture("gpt-6.2-sol", { instructions: SYSTEM })

    expect(JSON.stringify(second.input[0])).toBe(JSON.stringify(first.input[0]))
  })

  test("gpt-6.2 forwards the reasoning effort a reasoning model takes", async () => {
    const body = await capture("gpt-6.2-sol", { reasoningEffort: "medium", reasoningSummary: "auto" })

    expect(body.reasoning).toEqual({ effort: "medium", summary: "auto" })
  })

  test("a model with no system role keeps the instructions field", async () => {
    const body = await capture("o1-mini", { instructions: SYSTEM })

    expect(body.instructions).toBe(SYSTEM)
    expect(body.input.some((item: any) => item.role === "developer")).toBe(false)
  })
})