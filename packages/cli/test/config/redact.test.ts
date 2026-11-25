import { expect, test } from "bun:test"
import { redactBody, redactConfig } from "../../src/config/redact"
import { ModelsDev, Provider } from "../../src/provider"

const secret = "sk-test-example"
const set = "<redacted: set>"
const empty = "<redacted: empty>"

test("redacts exact credential keys in nested dictionaries and arrays without mutating them", () => {
  const input = {
    records: [
      { apiKey: secret, "ACCESS-TOKEN": secret, client_secret: "", idToken: null },
      { maxTokens: 4096, tokenBudget: 100, contextLimit: 8192, model: "test/example-tokenizer" },
    ],
  }
  const original = structuredClone(input)
  const result = redactConfig(input)
  expect(result).toEqual({
    records: [{ apiKey: set, "ACCESS-TOKEN": set, client_secret: empty, idToken: empty }, original.records[1]],
  })
  expect(result.records).not.toBe(input.records)
  expect(input).toEqual(original)
})

test("preserves open-container names and explicitly safe typed options", () => {
  expect(
    redactConfig({
      provider: {
        test: {
          env: ["HF_TOKEN"],
          options: {
            apiKey: secret,
            signingMaterial: secret,
            headers: { "X-Custom": secret, "X-Empty": "" },
            project: "example",
            location: "us-central1",
            region: "us-east-1",
            baseURL: `https://user:${secret}@example.com/v1`,
            maxTokens: 4096,
            tokenBudget: 100,
            contextLimit: 8192,
          },
        },
      },
      mcp: {
        example: { environment: { HF_TOKEN: secret, UNSET: "" }, headers: { Authorization: secret } },
      },
    }),
  ).toEqual({
    provider: {
      test: {
        env: ["HF_TOKEN"],
        options: {
          apiKey: set,
          signingMaterial: set,
          headers: { "X-Custom": set, "X-Empty": empty },
          project: "example",
          location: "us-central1",
          region: "us-east-1",
          baseURL: "https://example.com",
          maxTokens: 4096,
          tokenBudget: 100,
          contextLimit: 8192,
        },
      },
    },
    mcp: {
      example: { environment: { HF_TOKEN: set, UNSET: empty }, headers: { Authorization: set } },
    },
  })
})

test("strips URL userinfo and masks token-shaped and credential-labelled path segments", () => {
  expect(
    redactConfig({
      url: `https://user:${secret}@example.com/v1/${secret}/api_key/sk%2Dtest%2Dencoded/example-tokenizer`,
      description: `Authenticate with Bearer ${secret}`,
      callback: "https://example.com/callback?%63ookie=opaque&next=ready",
    }),
  ).toEqual({
    url: `https://example.com/v1/${set}/api_key/${set}/example-tokenizer`,
    description: "Authenticate with Bearer ****",
    callback: "https://example.com/callback?%63ookie=****&next=ready",
  })
})

test("masks command arguments in argv and command strings", () => {
  expect(
    redactConfig({
      server: {
        command: ["example", "--api-key", secret, "--client-secret=", "--refresh-token", "", "--maxTokens", "4096"],
      },
      inline: "example --verbose --api-key 'sk-test-value with spaces' --tokenBudget 100",
    }),
  ).toEqual({
    server: {
      command: [
        "example",
        "--api-key",
        set,
        `--client-secret ${empty}`,
        "--refresh-token",
        empty,
        "--maxTokens",
        "4096",
      ],
    },
    inline: `example --verbose --api-key ${set} --tokenBudget 100`,
  })
})

test("projects providers without runtime credentials or model request options", async () => {
  const catalog = await ModelsDev.get()
  const provider = Provider.fromModelsDevProvider(catalog.openai)
  provider.key = secret
  const baseURL = `https://user:${secret}@example.com/${secret}`
  provider.options = { apiKey: secret, baseURL }
  const modelID = Object.keys(provider.models)[0]!
  const model = provider.models[modelID]!
  model.headers = { Authorization: secret }
  model.options = { arbitrary: secret }
  model.variants = { example: { cookie: secret } }
  model.api.url = baseURL

  const result = Provider.publicInfo(provider)
  expect(result).not.toHaveProperty("key")
  expect(result.options).toEqual({ hasCredentials: true, baseURL: "https://example.com" })
  expect(result.models[modelID]).toMatchObject({
    options: {},
    headers: {},
    api: { url: "https://example.com" },
    variants: { example: {} },
  })
  expect(JSON.stringify(result)).not.toContain(secret)
  expect(provider.key).toBe(secret)
})

test("removes overwritten credential-bearing JSON entries from diagnostic bodies", () => {
  expect(redactBody(`{"error":{"api_key":"${secret}"},"error":{"message":"failed"}}`)).toBe(
    '{"error":{"message":"failed"}}',
  )
})
