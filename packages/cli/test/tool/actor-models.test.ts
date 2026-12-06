import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Provider } from "../../src/provider"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionCheckpoint } from "../../src/session/checkpoint"
import { MessageID, type SessionID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { ActorTool, resolveCallVariant, validateReasoningLevel } from "../../src/tool/actor"
import { ActorRegistry } from "../../src/actor/registry"
import { TaskRegistry } from "../../src/task/registry"
import { ActorWaiter } from "../../src/actor/waiter"
import { Team } from "../../src/team"
import { Truncate } from "../../src/tool"
import { ToolRegistry } from "../../src/tool"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { ProviderTest } from "../fake/provider"

afterEach(async () => {
  await Instance.disposeAll()
})

// One vision-capable model + one text-only model, exposed through Provider.list().
const visionModel = ProviderTest.model({
  id: ModelID.make("vision-1"),
  providerID: ProviderID.make("acme"),
  name: "Vision One",
  capabilities: {
    toolcall: true,
    attachment: true,
    reasoning: false,
    temperature: true,
    interleaved: false,
    input: { text: true, image: true, audio: false, video: false, pdf: true },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
  },
})

const textModel = ProviderTest.model({
  id: ModelID.make("text-1"),
  providerID: ProviderID.make("acme"),
  name: "Text One",
  // A model that declares reasoning levels, so the listing and the per-call
  // `variant` resolution have something real to advertise and validate.
  variants: { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } },
  capabilities: {
    toolcall: true,
    attachment: false,
    reasoning: false,
    temperature: true,
    interleaved: false,
    input: { text: true, image: false, audio: false, video: false, pdf: false },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
  },
})

const visionRef = `${visionModel.providerID}/${visionModel.id}`
const textRef = `${textModel.providerID}/${textModel.id}`

// An in-house vision model whose ref sorts alphabetically AFTER acme/vision-1,
// so plain alphabetic order would place it last — but vision preference must
// float it to the top (in-house beats alphabetic).
const inHouseVisionModel = ProviderTest.model({
  id: ModelID.make("mimo-v2.5"),
  providerID: ProviderID.make("xiaomi"),
  name: "MiMo Vision",
  capabilities: {
    toolcall: true,
    attachment: true,
    reasoning: false,
    temperature: true,
    interleaved: false,
    input: { text: true, image: true, audio: false, video: false, pdf: true },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
  },
})

const inHouseVisionRef = `${inHouseVisionModel.providerID}/${inHouseVisionModel.id}`

// A provider Info holding both models under a single provider.
const providerInfo = ProviderTest.info(
  { id: ProviderID.make("acme"), models: { [visionModel.id]: visionModel, [textModel.id]: textModel } },
  visionModel,
)

// The in-house provider Info holding the xiaomi vision model.
const inHouseInfo = ProviderTest.info(
  { id: ProviderID.make("xiaomi"), models: { [inHouseVisionModel.id]: inHouseVisionModel } },
  inHouseVisionModel,
)

// Provider layer whose list() returns both providers. Only list() is
// exercised by the models branch; the other methods keep the fake defaults.
const twoModelProvider = ProviderTest.fake({
  model: textModel,
  info: providerInfo,
  list: Effect.fn("TwoModelProvider.list")(() =>
    Effect.succeed({ [providerInfo.id]: providerInfo, [inHouseInfo.id]: inHouseInfo }),
  ),
})

const it = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    Bus.layer,
    Config.defaultLayer,
    twoModelProvider.layer,
    CrossSpawnSpawner.defaultLayer,
    Session.defaultLayer,
    Truncate.defaultLayer,
    ToolRegistry.defaultLayer,
    ActorRegistry.defaultLayer,
    ActorWaiter.layer.pipe(Layer.provide(Bus.layer), Layer.provide(ActorRegistry.defaultLayer), Layer.provide(Session.defaultLayer)),
    Team.defaultLayer,
    SessionCheckpoint.defaultLayer,
    TaskRegistry.defaultLayer,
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

it.live("actor gives model-selection guidance once, in the detailed tool description", () =>
  provideTmpdirInstance(() =>
    Effect.gen(function* () {
      const def = yield* (yield* ActorTool).init()
      expect(def.description.split("\n")[0]).toBe("Launch a new actor (subagent) to handle complex, multi-step tasks autonomously.")
      expect(def.description).toContain("Leave `model` unset unless the user or active skill/workflow")
      expect(def.description).toContain("ask the user which provider to use")
      expect(def.description).toContain("A configured or listed model can still fail when called.")
      expect(def.description).toContain("billed differently")

      for (const action of ["spawn", "run"] as const) {
        const schema = def.parameters.shape.operation.options.find((option) => option.shape.action.value === action)
        const description = schema && "model" in schema.shape ? schema.shape.model.description : undefined
        expect(description).toBe("A full provider/model ID or a model group name.")
      }
    }),
  ),
)

describe("actor tool — models action", () => {
  it.live(
    "models lists all configured models (both refs, vision tagged)",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const def = yield* (yield* ActorTool).init()

        const schema = def.parameters.shape.operation.options.find((option) => option.shape.action.value === "models")
        expect(schema?.shape.action.description).toBe("List configured models.")

        const result = yield* def.execute({ operation: { action: "models" } }, ctxFor(chat.id))

        expect(result.output).toContain(visionRef)
        expect(result.output).toContain("A listed model can still fail when called")
        expect(result.output).not.toContain("override")
        expect(result.output).toContain(textRef)
        expect(result.output).toContain(`${visionRef} (vision)`)
        expect(result.metadata.count).toBe(3)
        expect(result.metadata.total).toBe(3)
      }),
    ),
  )

  it.live(
    "models --vision lists only the vision-capable model",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const def = yield* (yield* ActorTool).init()

        const result = yield* def.execute({ operation: { action: "models", vision: true } }, ctxFor(chat.id))

        expect(result.output).toContain(visionRef)
        expect(result.output).toContain("A listed model can still fail when called")
        expect(result.output).toContain(inHouseVisionRef)
        expect(result.output).not.toContain(textRef)
        expect(result.metadata.count).toBe(2)
        expect(result.metadata.vision).toBe(true)
      }),
    ),
  )

  it.live(
    "models --vision orders the in-house model first despite alphabetic order",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const def = yield* (yield* ActorTool).init()

        const result = yield* def.execute({ operation: { action: "models", vision: true } }, ctxFor(chat.id))

        // xiaomi/mimo-v2.5 sorts alphabetically AFTER acme/vision-1, but in-house
        // preference must list it first.
        expect(result.output.indexOf(inHouseVisionRef)).toBeLessThan(result.output.indexOf(visionRef))
      }),
    ),
  )

  it.live(
    "models --limit 1 caps the list and mentions more",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const def = yield* (yield* ActorTool).init()

        const result = yield* def.execute({ operation: { action: "models", limit: 1 } }, ctxFor(chat.id))

        expect(result.metadata.count).toBe(1)
        expect(result.metadata.total).toBe(3)
        expect(result.output).toContain("more")
      }),
    ),
  )
})

describe("actor tool — reasoning level per call", () => {
  it.live(
    "models advertises each model's reasoning levels",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const def = yield* (yield* ActorTool).init()
        const result = yield* def.execute({ operation: { action: "models" } }, ctxFor(chat.id))
        expect(result.output).toContain(`${textRef} @ low,high`)
        expect(result.output).toContain("--variant")
      }),
    ),
  )

})

describe("actor tool — reasoning level validation", () => {
  test("a level the model declares is accepted", () => {
    expect(validateReasoningLevel("acme/text-1", "high", ["low", "high"])).toEqual({ ok: true, variant: "high" })
  })

  test("no level means no override, not an error", () => {
    expect(validateReasoningLevel("acme/text-1", undefined, ["low"])).toEqual({ ok: true })
  })

  test("an unknown level fails and lists what the model does offer", () => {
    const result = validateReasoningLevel("acme/text-1", "turbo", ["low", "high"])
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain("does not offer the 'turbo' reasoning level")
      expect(result.error).toContain("available: low, high")
    }
  })

  test("a model with no levels says so instead of listing an empty set", () => {
    const result = validateReasoningLevel("acme/text-1", "high", [])
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain("declares no levels")
  })
})

describe("actor tool — which level a call actually uses", () => {
  const model = { providerID: "acme", modelID: "text-1" }
  const base = { model, offered: ["low", "high"] }

  test("an explicit level wins over the agent's own and the parent's", () => {
    const result = resolveCallVariant({
      ...base,
      explicit: "low",
      agentVariant: "high",
      modelOverridden: false,
      agentHasModel: true,
      parentVariant: "max",
    })
    expect(result).toEqual({ ok: true, variant: "low" })
  })

  test("without an explicit level the agent keeps its own, applied downstream", () => {
    // Not passed through: SessionPrompt applies the agent's own level when none is given,
    // and pinning it here would skip that resolution.
    const result = resolveCallVariant({
      ...base,
      agentVariant: "high",
      modelOverridden: false,
      agentHasModel: true,
      parentVariant: "low",
    })
    expect(result).toEqual({ ok: true })
  })

  test("a model override hands the decision to the parent turn", () => {
    const result = resolveCallVariant({
      ...base,
      agentVariant: "high",
      modelOverridden: true,
      agentHasModel: true,
      parentVariant: "low",
    })
    expect(result).toEqual({ ok: true, variant: "low" })
  })

  test("an inherited level the target model does not offer is dropped, not forced", () => {
    const result = resolveCallVariant({
      ...base,
      modelOverridden: true,
      agentHasModel: true,
      parentVariant: "turbo",
    })
    expect(result).toEqual({ ok: true })
  })

  test("the same model always accepts the parent's level, offered or not", () => {
    const result = resolveCallVariant({
      ...base,
      modelOverridden: true,
      agentHasModel: true,
      parentVariant: "turbo",
      parentModel: { ...model },
    })
    expect(result).toEqual({ ok: true, variant: "turbo" })
  })

  test("an explicit level the resolved model does not declare fails", () => {
    const result = resolveCallVariant({ ...base, explicit: "turbo", modelOverridden: false, agentHasModel: true })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain("does not offer the 'turbo'")
  })
})
