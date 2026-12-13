import { describe, expect } from "bun:test"
import { Effect, FileSystem, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { z } from "zod"
import path from "path"
import { createHash } from "node:crypto"
import { ToolRegistry, Truncate } from "../../src/tool"
import { Agent, MCP_TOOL_ALLOWLIST_SENTINEL } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Session } from "../../src/session"
import { Identifier } from "../../src/id/id"
import { Permission } from "../../src/permission"
import { ProviderID, ModelID } from "../../src/provider/schema"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { testEffect } from "../lib/effect"
import type { Config } from "../../src/config"
import { provideTmpdirInstance } from "../fixture/fixture"

const it = testEffect(
  Layer.mergeAll(
    ToolRegistry.defaultLayer,
    Agent.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Truncate.defaultLayer,
    NodeFileSystem.layer,
  ),
)

describe("ToolRegistry.tools: toolset selection", () => {
  it.live("advertises only exec in Codex mode while keeping hidden tools registered", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const build = yield* agents.get("build")
        const tools = yield* reg.tools({
          providerID: ProviderID.opencode,
          modelID: ModelID.make("openai/gpt-5.4"),
          agent: build,
          harness: "codex",
        })
        const registered = yield* reg.registered({
          providerID: ProviderID.opencode,
          modelID: ModelID.make("openai/gpt-5.4"),
          agent: build,
          harness: "codex",
        })
        const ids = tools.map((tool) => tool.id)
        const nested = [
          "bash",
          "apply_patch",
          "view_image",
          "actor",
          "task",
          "question",
          "webfetch",
          "skill_search",
          "skill",
          "plan_exit",
          "memory",
          "history",
          "cron",
        ]

        expect(ids).toEqual(["exec"])
        expect(registered.map((tool) => tool.id)).toContain("webfetch")
        nested.forEach((id) => expect(ids).not.toContain(id))

        const description = tools.find((tool) => tool.id === "exec")?.description ?? ""
        expect(description).toContain("webfetch(input:")
        nested.filter((id) => id !== "bash").forEach((id) => expect(description).toContain(`${id}(input:`))
        expect(description).toContain("exec_command(input:")
        expect(description).not.toContain("\n  bash(input:")
        expect(description).toContain("`timeout` is always measured in milliseconds")
      }),
    ),
  )

  it.live("uses the harness rather than the model to select the toolset", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const build = yield* agents.get("build")
        const normalDefault = yield* reg.tools({
          providerID: ProviderID.make("xiaomi"),
          modelID: ModelID.make("mimo-v2.6"),
          agent: build,
        })
        const responsesDefault = yield* reg.tools({
          providerID: ProviderID.make("xiaomi"),
          modelID: ModelID.make("mimo-v2.6-ptc"),
          agent: build,
        })
        const normalCodex = yield* reg.tools({
          providerID: ProviderID.make("xiaomi"),
          modelID: ModelID.make("mimo-v2.6"),
          agent: build,
          harness: "codex",
        })
        const responsesCodex = yield* reg.tools({
          providerID: ProviderID.make("xiaomi"),
          modelID: ModelID.make("mimo-v2.6-ptc"),
          agent: build,
          harness: "codex",
        })

        expect(normalDefault.map((tool) => tool.id)).toContain("bash")
        expect(normalDefault.map((tool) => tool.id)).not.toContain("exec")
        expect(responsesDefault.map((tool) => tool.id)).toContain("bash")
        expect(responsesDefault.map((tool) => tool.id)).not.toContain("exec")
        expect(normalCodex.map((tool) => tool.id)).toEqual(["exec"])
        const gptDefault = yield* reg.tools({
          providerID: ProviderID.openai,
          modelID: ModelID.make("gpt-5.4"),
          agent: build,
        })
        expect(gptDefault.map((tool) => tool.id)).toContain("bash")
        expect(gptDefault.map((tool) => tool.id)).not.toContain("exec")
        expect(responsesCodex.map((tool) => tool.id)).toEqual(["exec"])
      }),
    ),
  )

  it.live("keeps the specialized-tool bash description outside Codex mode", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const general = yield* agents.get("general")
        if (!general) throw new Error("no general agent")
        const tools = yield* reg.tools({
          providerID: ProviderID.opencode,
          modelID: ModelID.make("opencode/claude-sonnet-4-6"),
          agent: general,
        })
        const bash = tools.find((tool) => tool.id === "bash")
        expect(bash?.description).toContain("DO NOT use it for file operations")
        expect(bash?.description).not.toContain("the dedicated `read`, `write`, and `edit` tools are unavailable")
        expect(tools.find((tool) => tool.id === "skill_search")?.description).not.toContain("first query")
        expect(tools.some((tool) => tool.id === "notebook_edit")).toBeTrue()
        expect(tools.some((tool) => tool.id === "grep")).toBeTrue()
        expect(tools.some((tool) => tool.id === "glob")).toBeTrue()
      }),
    ),
  )

  it.live("uses the filesystem-capable bash description and masks file tools in Codex mode", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const general = yield* agents.get("general")
        if (!general) throw new Error("no general agent")
        const tools = yield* reg.registered({
          providerID: ProviderID.opencode,
          modelID: ModelID.make("opencode/claude-sonnet-4-6"),
          agent: general,
          harness: "codex",
        })
        const bash = tools.find((tool) => tool.id === "bash")
        expect(bash?.description).toContain("the dedicated `read`, `write`, and `edit` tools are unavailable")
        expect(bash?.description).not.toContain("DO NOT use it for file operations")
        for (const id of ["read", "write", "edit", "multiedit", "grep", "glob", "notebook_edit"])
          expect(tools.some((tool) => tool.id === id)).toBeFalse()
      }),
    ),
  )

  it.live("task parameters expose the JSON operation schema (no script field)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const general = yield* agents.get("general")
        if (!general) throw new Error("no general agent")
        const tools = yield* reg.tools({
          providerID: ProviderID.opencode,
          modelID: ModelID.make("opencode/claude-sonnet-4-6"),
          agent: general,
        })
        const task = tools.find((t) => t.id === "task")
        expect(task).toBeDefined()
        // JSON mode → parameters is an object wrapping an `operation` discriminated
        // union (discriminator "action"). Confirm `operation` is present and `script`
        // (the shell-mode shape) is not.
        const schema = task!.parameters as any
        expect(schema.shape?.operation ?? schema._def?.shape?.operation).toBeDefined()
        expect(schema.shape?.script ?? schema._def?.shape?.script).toBeUndefined()
      }),
    ),
  )

  it.live("offers Exa search tools to no provider unless explicitly enabled", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const build = yield* agents.get("build")
        const ids = (providerID: string) =>
          reg
            .tools({ providerID: ProviderID.make(providerID), modelID: ModelID.make("mimo-v2.6"), agent: build })
            .pipe(Effect.map((tools) => tools.map((tool) => tool.id)))
        for (const providerID of ["xiaomi", "xiaomi-token-plan-cn", "openai", "opencode"]) {
          const tools = yield* ids(providerID)
          expect(tools).not.toContain("websearch")
          expect(tools).not.toContain("codesearch")
        }
      }),
    ),
  )
  it.live("offers each media tool only when the model and its adapter accept the kind", () => {
    const model = (input: Array<"text" | "image" | "audio" | "video">) => ({
      name: input.join("+"),
      tool_call: true,
      limit: { context: 8000, output: 1000 },
      modalities: { input, output: ["text" as const] },
    })
    const provider = (npm: string, models: Record<string, ReturnType<typeof model>>) => ({
      name: npm,
      npm,
      env: [],
      options: { apiKey: "test-key", baseURL: "https://example.com/v1" },
      models,
    })
    const config = {
      enabled_providers: ["media-compat", "media-anthropic", "media-undeclared"],
      provider: {
        "media-compat": provider("@ai-sdk/openai-compatible", {
          text: model(["text"]),
          image: model(["text", "image"]),
          av: model(["text", "audio", "video"]),
        }),
        "media-anthropic": provider("@ai-sdk/anthropic", { av: model(["text", "audio", "video"]) }),
        "media-undeclared": provider("@ai-sdk/openai", { av: model(["text", "audio", "video"]) }),
      },
    } satisfies Partial<Config.Info>

    return provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const reg = yield* ToolRegistry.Service
          const agents = yield* Agent.Service
          const build = yield* agents.get("build")
          const media = (providerID: string, modelID: string, harness?: "codex") =>
            reg
              .registered({
                providerID: ProviderID.make(providerID),
                modelID: ModelID.make(modelID),
                agent: build,
                harness,
              })
              .pipe(Effect.map((tools) => tools.map((tool) => tool.id)))
          const only = (ids: string[]) => ids.filter((id) => id.startsWith("read_") || id === "view_image")

          expect(only(yield* media("media-compat", "text"))).toEqual([])
          expect(only(yield* media("media-compat", "image"))).toEqual(["read_image"])
          expect(only(yield* media("media-compat", "av"))).toEqual(["read_audio", "read_video"])
          expect(only(yield* media("media-anthropic", "av"))).toEqual([])
          expect(only(yield* media("media-undeclared", "av"))).toEqual([])
          expect(only(yield* media("media-missing", "nope"))).toEqual([])
          expect(only(yield* media("media-compat", "image", "codex"))).toEqual(["view_image"])

          const tools = yield* reg.tools({
            providerID: ProviderID.make("media-compat"),
            modelID: ModelID.make("av"),
            agent: build,
          })
          const read = tools.find((tool) => tool.id === "read")?.description ?? ""
          expect(read).not.toContain("You can read and understand")
          expect(read).not.toContain("read_audio")
        }),
      { config },
    )
  })
})

describe("ToolRegistry.tools: isolated-actor surface", () => {
  // The wire schema an isolated actor pays on its first call: description plus
  // parameter JSON schema, in the order the registry emits them.
  const serialized = (tools: Array<{ id: string; description?: string; parameters: unknown }>) =>
    tools.map((tool) => ({
      name: tool.id,
      description: tool.description,
      parameters: z.toJSONSchema(tool.parameters as z.ZodType),
    }))
  const bytes = (tools: Array<{ id: string; description?: string; parameters: unknown }>) =>
    Buffer.byteLength(JSON.stringify(serialized(tools)), "utf-8")
  const hash = (tools: Array<{ id: string; description?: string; parameters: unknown }>) =>
    createHash("sha256").update(JSON.stringify(serialized(tools))).digest("hex")

  it.live("general and explore advertise less than the inherited surface", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const model = {
          providerID: ProviderID.opencode,
          modelID: ModelID.make("opencode/claude-sonnet-4-6"),
        }
        for (const name of ["general", "explore"]) {
          const agent = yield* agents.get(name)
          if (!agent.toolAllowlist) throw new Error(`${name} has no toolAllowlist`)
          const own = yield* reg.tools({ ...model, agent })
          const inherited = yield* reg.tools({ ...model, agent: { ...agent, toolAllowlist: undefined } })

          // The allowlist shrinks the SERIALIZED schema, not just execution.
          expect(bytes(own)).toBeLessThan(bytes(inherited))
          expect(own.length).toBeLessThan(inherited.length)
          // Deterministic order and bytes: an actor's prefix stays byte-stable
          // across its calls, so its own cache is reusable.
          expect(hash(own)).toBe(hash(yield* reg.tools({ ...model, agent })))
        }
      }),
    ),
  )

  it.live("keeps the tools each role actually needs", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const ids = (name: string) =>
          Effect.gen(function* () {
            const agent = yield* agents.get(name)
            const tools = yield* reg.tools({
              providerID: ProviderID.opencode,
              modelID: ModelID.make("opencode/claude-sonnet-4-6"),
              agent,
            })
            return tools.map((tool) => tool.id)
          })
        const general = yield* ids("general")
        for (const id of ["bash", "read", "glob", "grep", "edit", "write", "task", "exec", "actor", "skill"])
          expect(general).toContain(id)
        const explore = yield* ids("explore")
        for (const id of ["bash", "read", "glob", "grep", "exec", "actor"]) expect(explore).toContain(id)
        for (const id of ["edit", "write", "notebook_edit", "task"]) expect(explore).not.toContain(id)
        // The `mcp:*` sentinel opens the MCP gate; it is not a tool id, so it must
        // never appear as an advertised definition.
        expect(general).not.toContain(MCP_TOOL_ALLOWLIST_SENTINEL)
        expect(general).toContain("mcp_tool_search")
        expect(explore).not.toContain(MCP_TOOL_ALLOWLIST_SENTINEL)
      }),
    ),
  )

  it.live("releases a session's pinned tool originals when the session is deleted", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const truncate = yield* Truncate.Service
        const fs = yield* FileSystem.FileSystem
        // Building the instance state installs the session.deleted hook.
        yield* reg.ids()
        yield* fs.makeDirectory(Truncate.DIR, { recursive: true })
        const file = path.join(Truncate.DIR, Identifier.create("tool", "ascending", Date.now() - 10 * 86400_000))
        yield* fs.writeFileString(file, "retained evidence")
        yield* truncate.seal(file, { tool: "bash", sessionID: "ses_delete_me" })
        yield* truncate.pin(file, "session:ses_delete_me")
        expect((yield* truncate.original(file))?.pinned).toBe(true)

        yield* Effect.promise(() =>
          Bus.publish(Session.Event.Deleted, { sessionID: "ses_delete_me", info: {} } as never),
        )
        // The hook releases asynchronously; poll instead of guessing a delay.
        let pinned = true
        for (let i = 0; i < 40 && pinned; i++) {
          yield* Effect.sleep("50 millis")
          pinned = (yield* truncate.original(file))?.pinned ?? false
        }
        expect(pinned).toBe(false)
        expect(yield* fs.exists(file)).toBe(true)
      }),
    ),
  )

  it.live("reload releases the session-deleted subscriber it installed", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const truncate = yield* Truncate.Service
        const fs = yield* FileSystem.FileSystem
        const settle = (file: string) =>
          Effect.gen(function* () {
            let pinned = true
            for (let i = 0; i < 20 && pinned; i++) {
              yield* Effect.sleep("50 millis")
              pinned = (yield* truncate.original(file))?.pinned ?? false
            }
            return pinned
          })
        const pin = (sessionID: string, name: string) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(Truncate.DIR, { recursive: true })
            const file = path.join(Truncate.DIR, Identifier.create("tool", "ascending", Date.now() - 10 * 86400_000))
            yield* fs.writeFileString(file, `evidence for ${name}`)
            yield* truncate.seal(file, { tool: "bash", sessionID })
            yield* truncate.pin(file, `session:${sessionID}`)
            return file
          })

        // init installs the hook
        yield* reg.ids()
        // reload invalidates the state; its scope finalizer must release the
        // subscription, so a delete published while nothing re-initialised is
        // heard by nobody.
        yield* reg.reload()
        const orphan = yield* pin("ses_reload_orphan", "orphan")
        yield* Effect.promise(() =>
          Bus.publish(Session.Event.Deleted, { sessionID: "ses_reload_orphan", info: {} } as never),
        )
        expect(yield* settle(orphan)).toBe(true)

        // Re-initialising installs exactly one hook again, and it works.
        yield* reg.ids()
        yield* Effect.promise(() =>
          Bus.publish(Session.Event.Deleted, { sessionID: "ses_reload_orphan", info: {} } as never),
        )
        expect(yield* settle(orphan)).toBe(false)
      }),
    ),
  )

  it.live("changes the advertised surface without touching permissions", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        for (const name of ["general", "explore"]) {
          const agent = yield* agents.get(name)
          // A schema filter is not a permission rule: the allowlist must not
          // widen or narrow what the agent is allowed to do.
          expect(Agent.runtimePermission({ ...agent, toolAllowlist: undefined })).toEqual(
            Agent.runtimePermission(agent),
          )
        }
        const general = yield* agents.get("general")
        const runtime = Agent.runtimePermission(general)
        for (const tool of ["read", "edit", "write", "bash"]) {
          expect(Permission.evaluate(tool, "*", runtime).action).toBe("allow")
        }
      }),
    ),
  )
})
