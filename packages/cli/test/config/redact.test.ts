import { expect, test } from "bun:test"
import { redactBody, redactConfig, redactString } from "../../src/config/redact"
import { errorMessage } from "../../src/util/error"
import { ModelsDev, Provider } from "../../src/provider"

const secret = "sk-test-example"
// Not token-shaped, so a test using it proves the redaction rule under test and
// not the sk-/hf_/ghp_ pattern sweep that would mask it anyway.
const plain = "plaincredential"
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
    callback: "https://example.com/callback?%63ookie=****&next=****",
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

test("keeps a loopback provider's key, because the voice client must send it", async () => {
  const catalog = await ModelsDev.get()
  const provider = Provider.fromModelsDevProvider(catalog.openai)
  const baseURL = "http://127.0.0.1:8765/v1"
  provider.options = { apiKey: "local", baseURL }
  const result = Provider.publicInfo(provider)
  expect(result).not.toHaveProperty("key")
  expect(result.options).toEqual({ hasCredentials: true, baseURL, apiKey: "local" })
})

test("still redacts a cloud provider's key even when the provider has one", async () => {
  const catalog = await ModelsDev.get()
  const provider = Provider.fromModelsDevProvider(catalog.openai)
  provider.options = { apiKey: "sk-live-should-not-travel", baseURL: "https://api.example.test/v1" }
  const result = Provider.publicInfo(provider)
  expect(JSON.stringify(result)).not.toContain("sk-live-should-not-travel")
  expect(result.options).toEqual({ hasCredentials: true, baseURL: "https://api.example.test" })
})

test("redacts the message and stack of an error that carries a resolved credential", () => {
  // SessionProcessor.halt logs these before `parse(e)` redacts anything, so this
  // is the expression that has to hold: an error thrown while fetching a signed
  // URL, with the credential in the URL and in the stack frames.
  const url = `https://user:${plain}@example.test/v1?api_key=${plain}`
  const error = new Error(`failed to connect to ${url}`)
  error.stack = `Error: failed to connect to ${url}\n    at fetch (${url})`
  expect(redactString(errorMessage(error))).not.toContain(plain)
  expect(redactString(error.stack)).not.toContain(plain)
})

test("masks a credential pair embedded in a larger string, in a message and in a stack frame", () => {
  // SessionProcessor.halt logs this before `parse(e)`; the body is JSON only in
  // the fragment, so `redactBody`'s parse never runs over it.
  const message = `failed {"api_key_value":"${plain}"}`
  expect(redactString(message)).toBe(`failed {"api_key_value":"${set}"}`)

  const error = new Error(message)
  error.stack = `Error: ${message}\n    at callProvider (/srv/example/handler.ts:10:5)`
  expect(redactString(error.stack)).toBe(
    `Error: failed {"api_key_value":"${set}"}\n    at callProvider (/srv/example/handler.ts:10:5)`,
  )

  // A quoted pair whose name is not credential-bearing stays readable.
  expect(redactString(`failed {"model":"test/example-tokenizer"}`)).toBe(
    `failed {"model":"test/example-tokenizer"}`,
  )
})

test("masks a credential-named field whatever its type, object or array", () => {
  // The name is the evidence, not the value's shape: recursing into a wrapper
  // published `{"value": "<secret>"}` in clear.
  expect(
    redactBody(
      JSON.stringify({
        private_key: { value: plain, format: "pem" },
        apiKeys: [plain, plain],
        nested: { client_secret: [{ rotated: plain }] },
      }),
    ),
  ).toBe(
    JSON.stringify({
      private_key: set,
      apiKeys: set,
      nested: { client_secret: set },
    }),
  )
})

test("keeps names that mention a key or a token without carrying one", () => {
  // A cache key names a slot, not a capability. The name heuristic matched the
  // `key` suffix and the options whitelist knew nothing else, so both paths
  // masked a diagnostic field that says nothing secret.
  expect(
    redactConfig({
      cacheKey: "cache-id",
      promptCacheKey: "session-id",
      usage: { promptTokens: 10 },
      keyless: true,
      keyboard: "us",
      model: "test/example-tokenizer",
      provider: {
        test: {
          options: { apiKey: plain, cacheKey: "cache-id", promptCacheKey: "session-id", maxTokens: 4096, tokenBudget: 100 },
        },
      },
    }),
  ).toEqual({
    cacheKey: "cache-id",
    promptCacheKey: "session-id",
    usage: { promptTokens: 10 },
    keyless: true,
    keyboard: "us",
    model: "test/example-tokenizer",
    provider: {
      test: {
        options: { apiKey: set, cacheKey: "cache-id", promptCacheKey: "session-id", maxTokens: 4096, tokenBudget: 100 },
      },
    },
  })
})

test("removes overwritten credential-bearing JSON entries from diagnostic bodies", () => {
  expect(redactBody(`{"error":{"api_key":"${secret}"},"error":{"message":"failed"}}`)).toBe(
    '{"error":{"message":"failed"}}',
  )
})

test("masks a bare --key argument in argv and in command strings, and keeps token budgets", () => {
  expect(
    redactConfig({
      server: {
        command: ["server", "--key", plain, "--api-key", plain, "--token", plain, "--secret", plain],
      },
      separated: `server --key ${plain} --api-key ${plain} --token ${plain} --secret ${plain}`,
      inline: `server --key=${plain} --api-key=${plain} --token=${plain} --secret=${plain}`,
      safe: `server --maxTokens 4096 --tokenBudget 100 --tokenizer example-tokenizer`,
    }),
  ).toEqual({
    server: {
      command: ["server", "--key", set, "--api-key", set, "--token", set, "--secret", set],
    },
    separated: `server --key ${set} --api-key ${set} --token ${set} --secret ${set}`,
    inline: `server --key ${set} --api-key ${set} --token ${set} --secret ${set}`,
    safe: "server --maxTokens 4096 --tokenBudget 100 --tokenizer example-tokenizer",
  })
})

test("masks single-dash credential flags and the -k short alias, in argv and in command strings", () => {
  expect(
    redactConfig({
      server: {
        command: ["server", "-api-key", plain, "-k", plain, "-token", plain, "-verbose"],
      },
      separated: `server -api-key ${plain} -k ${plain} -token ${plain} -verbose`,
      inline: `server -api-key=${plain} -k=${plain} -token=${plain}`,
      safe: "server -maxTokens 4096 -tokenizer example-tokenizer",
      hyphenated: "the my-api-key setting is documented elsewhere",
    }),
  ).toEqual({
    server: {
      command: ["server", "-api-key", set, "-k", set, "-token", set, "-verbose"],
    },
    separated: `server -api-key ${set} -k ${set} -token ${set} -verbose`,
    inline: `server -api-key ${set} -k ${set} -token ${set}`,
    safe: "server -maxTokens 4096 -tokenizer example-tokenizer",
    hyphenated: "the my-api-key setting is documented elsewhere",
  })
})

test("masks credential names a diagnostic body spells its own way, and keeps the safe names", () => {
  expect(
    redactBody(
      JSON.stringify({
        error: { api_key_value: plain, "X-Auth-Token": plain, clientSecretHash: plain, passwordHint: plain },
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        limits: { maxTokens: 4096, tokenBudget: 100, contextLimit: 8192 },
        model: "test/example-tokenizer",
        tokenizer: "example-tokenizer",
        keyless: true,
      }),
    ),
  ).toBe(
    JSON.stringify({
      error: { api_key_value: set, "X-Auth-Token": set, clientSecretHash: set, passwordHint: set },
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      limits: { maxTokens: 4096, tokenBudget: 100, contextLimit: 8192 },
      model: "test/example-tokenizer",
      tokenizer: "example-tokenizer",
      keyless: true,
    }),
  )
})

test("masks every URL query value, including signed-URL parameters, and keeps the names", () => {
  expect(
    redactConfig({
      signed: `https://example.test/path?sig=${plain}&X-Amz-Signature=${plain}&access_token=${plain}&token=${plain}&page=2`,
      unsigned: `https://example.test/v1/models?page=2`,
      empty: "https://example.test/?sig=",
      path: `https://example.test/v1/api_key/${plain}`,
    }),
  ).toEqual({
    signed: "https://example.test/path?sig=****&X-Amz-Signature=****&access_token=****&token=****&page=****",
    unsigned: "https://example.test/v1/models?page=****",
    empty: "https://example.test/?sig=",
    path: "https://example.test/v1/api_key/<redacted: set>",
  })
})

test("keeps compaction.max_context budgets whose model ref contains a credential word", () => {
  const max_context = {
    "bailian-token-plan-openai/deepseek-v4.1-flash-1214": "1M",
    "bailian-token-plan/qwen3.8-flash": "750K",
    "openai/gpt-5": 500_000,
  }
  expect(redactConfig({ compaction: { max_context } })).toEqual({ compaction: { max_context } })
})
