import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Agent } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Provider } from "../../src/provider"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { ActorRegistry } from "../../src/actor/registry"
import { ActorWaiter } from "../../src/actor/waiter"
import { TaskRegistry } from "../../src/task/registry"
import { Truncate } from "../../src/tool"
import { ActorTool } from "../../src/tool/actor"
import { coerceActorArguments, OPERATION_KEYS, OPERATION_KEYS_BY_ACTION } from "../../src/tool/actor-args"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await Instance.disposeAll()
})

const CORRECT = {
  operation: {
    action: "spawn",
    description: "inspect the bug",
    prompt: "look into it",
    subagent_type: "general",
  },
} as const

// Shape A: subagent_type hoisted to the root beside the envelope. Unrepaired it
// fails with `Unrecognized key: "subagent_type"` plus
// `Invalid option: expected one of "explore"|"general"`, so nothing spawns.
const TOP_LEVEL_SUBAGENT_TYPE = {
  operation: { action: "spawn", description: "inspect the bug", prompt: "look into it" },
  subagent_type: "general",
}

// Shape B: the whole envelope stringified, which fails with
// `Invalid input: expected object, received string`.
const STRINGIFIED_OPERATION = {
  operation: JSON.stringify({ action: "spawn", description: "inspect the bug", prompt: "look into it" }),
  subagent_type: "general",
}
const STRINGIFIED_OPERATION_RAW_NEWLINES = {
  operation:
    '{"action": "spawn", "description": "inspect the bug", "prompt": "look into it\n\nsecond line\tindented", "subagent_type": "general"}',
}

describe("coerceActorArguments", () => {
  test("moves a top-level subagent_type into the operation envelope", () => {
    expect(coerceActorArguments(TOP_LEVEL_SUBAGENT_TYPE)).toEqual({ operation: CORRECT.operation })
    expect(coerceActorArguments(TOP_LEVEL_SUBAGENT_TYPE)).not.toHaveProperty("subagent_type")
  })

  test("a nested subagent_type wins over a stray top-level one", () => {
    expect(
      coerceActorArguments({
        operation: { action: "spawn", description: "d", prompt: "p", subagent_type: "explore" },
        subagent_type: "general",
      }),
    ).toEqual({ operation: { action: "spawn", description: "d", prompt: "p", subagent_type: "explore" } })
  })

  test("parses a stringified operation envelope", () => {
    expect(coerceActorArguments(STRINGIFIED_OPERATION)).toEqual({ operation: CORRECT.operation })
  })

  test("parses a stringified envelope containing raw CR/LF/TAB", () => {
    expect(coerceActorArguments(STRINGIFIED_OPERATION_RAW_NEWLINES)).toEqual({
      operation: {
        action: "spawn",
        description: "inspect the bug",
        prompt: "look into it\n\nsecond line\tindented",
        subagent_type: "general",
      },
    })
  })

  test("wraps a flat bag and defaults the action to spawn", () => {
    expect(coerceActorArguments({ description: "d", prompt: "p", subagent_type: "general" })).toEqual({
      operation: { action: "spawn", description: "d", prompt: "p", subagent_type: "general" },
    })
    expect(coerceActorArguments({ action: "status", actor_id: "general-1" })).toEqual({
      operation: { action: "status", actor_id: "general-1" },
    })
  })

  test("valid input is returned unchanged (same reference)", () => {
    const valid = { operation: { action: "status" as const, actor_id: "general-1" } }
    expect(coerceActorArguments(valid)).toBe(valid)
    const correct: unknown = JSON.parse(JSON.stringify(CORRECT))
    expect(coerceActorArguments(correct)).toBe(correct)
  })

  test("an unparseable operation string is passed through untouched", () => {
    for (const value of [
      { operation: "{not json" },
      { operation: "{not json", subagent_type: "general" },
      { operation: "42" },
      { operation: "null" },
    ]) {
      expect(coerceActorArguments(value)).toEqual(value)
    }
  })

  test("never invents or rewrites a subagent_type", () => {
    expect(coerceActorArguments({ operation: { action: "spawn" }, subagent_type: "does-not-exist" })).toEqual({
      operation: { action: "spawn", subagent_type: "does-not-exist" },
    })
  })

  test("non-object input is returned unchanged", () => {
    for (const value of [undefined, null, "", "{}", 7, ["operation"]]) expect(coerceActorArguments(value)).toBe(value)
  })

  // The shape that produced `Unrecognized key: "task_id"` for a status call,
  // which reads as "task_id is not supported".
  test("drops a stray key the selected action cannot honour instead of nesting it", () => {
    expect(coerceActorArguments({ operation: { action: "status", actor_id: "explore-3" }, task_id: "T7" })).toEqual({
      operation: { action: "status", actor_id: "explore-3" },
    })
  })

  test("lifts a stray variant into a spawn envelope, and a nested variant still wins", () => {
    expect(
      coerceActorArguments({
        operation: { action: "spawn", prompt: "p", subagent_type: "general" },
        variant: "medium",
      }),
    ).toEqual({ operation: { action: "spawn", prompt: "p", subagent_type: "general", variant: "medium" } })
    expect(
      coerceActorArguments({
        operation: { action: "spawn", prompt: "p", subagent_type: "general", variant: "high" },
        variant: "medium",
      }),
    ).toEqual({ operation: { action: "spawn", prompt: "p", subagent_type: "general", variant: "high" } })
  })

  test("lifts every operation-scoped key the selected action declares", () => {
    expect(
      coerceActorArguments({
        operation: { action: "spawn", description: "d", prompt: "p", subagent_type: "general" },
        model: "test/model",
        variant: "medium",
        command: "review",
        task_id: "T7",
        output_schema: { type: "object" },
      }),
    ).toEqual({
      operation: {
        action: "spawn",
        description: "d",
        prompt: "p",
        subagent_type: "general",
        model: "test/model",
        variant: "medium",
        command: "review",
        task_id: "T7",
        output_schema: { type: "object" },
      },
    })
  })

  test("a stray action fills an envelope that has none", () => {
    expect(coerceActorArguments({ operation: { actor_id: "explore-3" }, action: "status" })).toEqual({
      operation: { actor_id: "explore-3", action: "status" },
    })
  })

  test("leaves a key no branch declares beside the envelope so validation reports it", () => {
    expect(coerceActorArguments({ operation: { action: "status", actor_id: "explore-3" }, bogus_key: 1 })).toEqual({
      operation: { action: "status", actor_id: "explore-3" },
      bogus_key: 1,
    })
  })

  test("a stray key beside an unknown action is moved, not dropped", () => {
    expect(coerceActorArguments({ operation: { action: "bogus" }, task_id: "T7" })).toEqual({
      operation: { action: "bogus", task_id: "T7" },
    })
  })
})

// The behaviour-level seam test would have to build the Agent/Truncate service
// layer (Agent pulls Provider), which costs several seconds of module load in a
// suite that runs every tool test file under bun's default 5s per-test budget
// and is already at the edge. Assert the seam's invariants on the source
// instead: repair before validation, and the repaired value (never the raw one)
// reaches execute. Verified manually that a live version of this test fails with
// the two original zod errors when the wiring is removed.
describe("the coercion seam is wired", () => {
  const toolSource = readFileSync(path.join(import.meta.dir, "../../src/tool/tool.ts"), "utf8")
  const actorSource = readFileSync(path.join(import.meta.dir, "../../src/tool/actor.ts"), "utf8")

  test("wrap() repairs before validating and executes the repaired value", () => {
    expect(toolSource).toContain("coerceArgs ? coerceArgs(args) : args")
    expect(toolSource).toContain("toolInfo.parameters.parse(input)")
    expect(toolSource).toContain("execute(input, ctx)")
    expect(toolSource).not.toContain("parameters.parse(args)")
    expect(toolSource).not.toContain("execute(args, ctx)")
  })

  test("the actor tool installs the repair", () => {
    expect(actorSource).toContain("coerceArgs: coerceActorArguments")
  })
})

const schemaLayer = Layer.mergeAll(
  Agent.defaultLayer,
  Bus.layer,
  Config.defaultLayer,
  Provider.defaultLayer,
  CrossSpawnSpawner.defaultLayer,
  Session.defaultLayer,
  Truncate.defaultLayer,
  ActorRegistry.defaultLayer,
  ActorWaiter.layer.pipe(
    Layer.provide(Bus.layer),
    Layer.provide(ActorRegistry.defaultLayer),
    Layer.provide(Session.defaultLayer),
  ),
  TaskRegistry.defaultLayer,
)

const it = testEffect(schemaLayer)

// The repair's job is to make the call the model meant reach execution, so the
// acceptance is the tool's own schema, not a restatement of the repair.
describe("repaired arguments validate against the actor tool schema", () => {
  it.live("a stray task_id beside a status envelope validates after repair", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const tool = yield* ActorTool
        const def = yield* tool.init()
        const raw = { operation: { action: "status", actor_id: "explore-3" }, task_id: "T7" }
        // Red before the repair: root-level `Unrecognized key: "task_id"`.
        expect(def.parameters.safeParse(raw).success).toBe(false)
        expect(def.parameters.safeParse(coerceActorArguments(raw)).success).toBe(true)
      }),
    ),
  )

  it.live("a stray variant beside a spawn envelope reaches it and validates", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const tool = yield* ActorTool
        const def = yield* tool.init()
        const raw = {
          operation: { action: "spawn", description: "d", prompt: "p", subagent_type: "general" },
          variant: "medium",
        }
        expect(def.parameters.safeParse(raw).success).toBe(false)
        const repaired = coerceActorArguments(raw)
        expect(def.parameters.safeParse(repaired).success).toBe(true)
        expect(repaired).toEqual({
          operation: { action: "spawn", description: "d", prompt: "p", subagent_type: "general", variant: "medium" },
        })
      }),
    ),
  )

  it.live("a genuinely unknown key still fails validation", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const tool = yield* ActorTool
        const def = yield* tool.init()
        const raw = { operation: { action: "status", actor_id: "explore-3" }, bogus_key: 1 }
        const repaired = coerceActorArguments(raw)
        expect(repaired).toEqual(raw)
        expect(def.parameters.safeParse(repaired).success).toBe(false)
      }),
    ),
  )
})

// Drift guard: the repair set is a second copy of the union's shape, so the
// tool's own schemas are the source of truth. Adding a parameter to a branch
// without teaching the repair about it fails here instead of silently
// returning to the `Unrecognized key` misdiagnosis.
describe("the repair set tracks the actor tool's schemas", () => {
  const actorSource = readFileSync(path.join(import.meta.dir, "../../src/tool/actor.ts"), "utf8")

  /** Top-level keys of `const <name> = z.strictObject({ ... })`. */
  function strictObjectKeys(name: string): string[] {
    const header = `const ${name} = z.strictObject({`
    const start = actorSource.indexOf(header)
    expect(start).toBeGreaterThanOrEqual(0)
    const open = start + header.length - 1
    let depth = 0
    let close = open
    for (let i = open; i < actorSource.length; i++) {
      if (actorSource[i] === "{") depth++
      else if (actorSource[i] === "}") {
        depth--
        if (depth === 0) {
          close = i
          break
        }
      }
    }
    const keys: string[] = []
    let inner = 0
    for (const line of actorSource.slice(open + 1, close).split("\n")) {
      if (inner === 0) {
        const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(line.trim())
        if (match) keys.push(match[1])
      }
      for (const char of line) {
        if (char === "{") inner++
        else if (char === "}") inner--
      }
    }
    return keys
  }

  for (const [action, name] of [
    ["spawn", "spawnSchema"],
    ["run", "runSchema"],
    ["status", "statusSchema"],
    ["list", "listSchema"],
    ["wait", "waitSchema"],
    ["cancel", "cancelSchema"],
    ["send", "sendSchema"],
    ["models", "modelsSchema"],
  ] as const) {
    test(`every key the ${action} branch declares is in the repair set`, () => {
      const declared = strictObjectKeys(name)
      // Guard against a parser that silently matches nothing.
      expect(declared).toContain("action")
      expect(declared.length).toBeGreaterThan(1)
      expect([...declared].sort()).toEqual(["action", ...OPERATION_KEYS_BY_ACTION[action]].sort())
      for (const key of declared) expect(OPERATION_KEYS).toContain(key)
    })
  }

  test("the repair set carries no key no branch declares", () => {
    const declared = new Set(
      [
        "spawnSchema",
        "runSchema",
        "statusSchema",
        "listSchema",
        "waitSchema",
        "cancelSchema",
        "sendSchema",
        "modelsSchema",
      ].flatMap(strictObjectKeys),
    )
    for (const key of OPERATION_KEYS) expect(declared).toContain(key)
  })
})
