import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import * as fs from "fs/promises"
import path from "path"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Memory } from "../../src/memory"
import { Session } from "../../src/session"
import { SessionCheckpoint } from "../../src/session/checkpoint"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { checkpointPath } from "../../src/session/checkpoint-paths"
import { budgetProse, isProtectedHeading, splitProseSections } from "../../src/session/rebuild-files"
import type { Interface as SessionInterface } from "../../src/session/session"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { TaskRegistry } from "../../src/task/registry"
import { ActorRegistry } from "../../src/actor/registry"
import { ActorRegistryTable } from "../../src/actor/actor.sql"
import { Instance } from "../../src/project/instance"
import { Database } from "../../src/storage"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await Instance.disposeAll()
})

// Database.Client is a process-level singleton; orphan recovery only cleans rows
// whose instance_id differs, so same-process test leftovers survive. Wipe them.
beforeEach(() => {
  Database.use((db) => db.delete(ActorRegistryTable).run())
})

const it = testEffect(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    Bus.defaultLayer,
    Config.defaultLayer,
    Memory.defaultLayer,
    Session.defaultLayer,
    TaskRegistry.defaultLayer,
    ActorRegistry.defaultLayer,
    SessionCheckpoint.defaultLayer,
  ),
)

describe("renderRebuildContext v3", () => {
  it.live("keeps a recovery pointer when both recent input caps are one token", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const cp = yield* SessionCheckpoint.Service
          const session = yield* Session.Service
          const { id: sessionID } = yield* session.create({ title: "Example" })
          const messageID = MessageID.ascending()
          yield* session.updateMessage({
            id: messageID,
            sessionID,
            role: "user",
            agent: "build",
            model: { providerID: ProviderID.make("test"), modelID: ModelID.make("model") },
            time: { created: Date.now() },
          })
          yield* session.updatePart({
            id: PartID.ascending(),
            messageID,
            sessionID,
            type: "text",
            text: "Preserve this request. ".repeat(100),
          })

          const { text } = yield* cp.renderRebuildContext(sessionID)
          expect(text).toContain("Recent user input (verbatim)")
          expect(text).toContain(`history around message_id=${messageID}, then get(part_id)`)
          expect(text).not.toContain("Preserve this request.")
        }),
      { outsideGit: true, config: { checkpoint: { push_caps: { recent_user: 1, recent_user_per_msg: 1 } } } },
    ),
  )

  it.live("returns empty when no memory or tasks", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const cp = yield* SessionCheckpoint.Service
          const memory = yield* Memory.Service
          const session = yield* Session.Service
          const root = yield* memory.root()
          yield* Effect.promise(() =>
            Promise.all([
              fs.rm(path.join(root, "global"), { recursive: true, force: true }).catch(() => undefined),
              fs.rm(path.join(root, "projects"), { recursive: true, force: true }).catch(() => undefined),
            ]),
          )
          const sess = yield* session.create({ title: "Test" })
          const { text: out } = yield* cp.renderRebuildContext(sess.id)
          expect(out).toBe("")
        }),
      { outsideGit: true, config: { checkpoint: { push_caps: { recent_user: 0 } } } },
    ),
  )

  it.live("includes tasks ledger when tasks exist", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const reg = yield* TaskRegistry.Service
        const sess = yield* session.create({ title: "Test" })
        yield* reg.create({ session_id: sess.id, summary: "Refactor auth" })

        const { text: out } = yield* cp.renderRebuildContext(sess.id)
        expect(out).not.toContain("<system-reminder>")
        expect(out).not.toContain('memory({ action: "search"')
        expect(out).toContain("Tasks ledger")
        expect(out).toContain("T1")
        expect(out).toContain("Refactor auth")
      }),
    ),
  )

  it.live("includes project memory section when memory.md exists", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const memory = yield* Memory.Service
        const session = yield* Session.Service
        const sess = yield* session.create({ title: "Test" })
        const root = yield* memory.root()
        const projectID = Instance.project.id
        const projDir = path.join(root, "projects", projectID)
        yield* Effect.promise(() => fs.mkdir(projDir, { recursive: true }))
        yield* Effect.promise(() =>
          fs.writeFile(path.join(projDir, "MEMORY.md"), "用 Bun 不用 npm"),
        )

        const { text: out } = yield* cp.renderRebuildContext(sess.id)
        expect(out).toContain("# Project durable knowledge")
        expect(out).toContain("用 Bun 不用 npm")
        // No global/MEMORY.md written → no spurious Global memory header.
        expect(out).not.toContain("# Global memory")
      }),
    ),
  )

  it.live("includes global memory section when global/MEMORY.md exists", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const memory = yield* Memory.Service
        const session = yield* Session.Service
        const sess = yield* session.create({ title: "Test" })
        const root = yield* memory.root()
        const globalDir = path.join(root, "global")
        yield* Effect.promise(() => fs.mkdir(globalDir, { recursive: true }))
        yield* Effect.promise(() =>
          fs.writeFile(path.join(globalDir, "MEMORY.md"), "prefer terse responses"),
        )

        const { text: out } = yield* cp.renderRebuildContext(sess.id)
        expect(out).toContain("# Global memory")
        expect(out).toContain("prefer terse responses")
      }),
    ),
  )

  it.live("global-only session does not early-bail", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const memory = yield* Memory.Service
        const session = yield* Session.Service
        const sess = yield* session.create({ title: "Test" })
        const root = yield* memory.root()
        const globalDir = path.join(root, "global")
        yield* Effect.promise(() => fs.mkdir(globalDir, { recursive: true }))
        yield* Effect.promise(() =>
          fs.writeFile(path.join(globalDir, "MEMORY.md"), "global only content"),
        )

        // No tasks, no checkpoint.md, no project memory.md — only global.
        const { text: out } = yield* cp.renderRebuildContext(sess.id)
        expect(out).not.toBe("")
        expect(out).toContain("global only content")
      }),
    ),
  )

  it.live("includes task in tasks ledger and memory index references progress.md", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const memory = yield* Memory.Service
        const session = yield* Session.Service
        const reg = yield* TaskRegistry.Service
        const sess = yield* session.create({ title: "Test" })

        const t1 = yield* reg.create({ session_id: sess.id, summary: "Auth" })

        const root = yield* memory.root()
        const taskDir = path.join(root, "sessions", sess.id, "tasks", t1.id)
        yield* Effect.promise(() => fs.mkdir(taskDir, { recursive: true }))
        yield* Effect.promise(() =>
          fs.writeFile(path.join(taskDir, "progress.md"), "Step 1 done. Working on step 2."),
        )

        const { text: out } = yield* cp.renderRebuildContext(sess.id)
        expect(out).toContain(t1.id)
        expect(out).toContain("Tasks ledger")
        expect(out).toContain("Memory keys index")
        expect(out).toContain("progress.md")
      }),
    ),
  )

  it.live("no reminder when lastMessageInfo is assistant+stop (the next request is the user's)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const reg = yield* TaskRegistry.Service
        const sess = yield* session.create({ title: "Test" })
        yield* reg.create({ session_id: sess.id, summary: "Some task" })

        const { text: stopped } = yield* cp.renderRebuildContext(sess.id, { lastMessageInfo: { role: "assistant", finish: "stop" } })
        const { text: user } = yield* cp.renderRebuildContext(sess.id, { lastMessageInfo: { role: "user" } })
        expect(stopped).toBe(user)
      }),
    ),
  )

  it.live("appends autonomousLoopReminder when lastMessageInfo is assistant+tool-calls", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const reg = yield* TaskRegistry.Service
        const sess = yield* session.create({ title: "Test" })
        yield* reg.create({ session_id: sess.id, summary: "Some task" })

        const { text: out } = yield* cp.renderRebuildContext(sess.id, { lastMessageInfo: { role: "assistant", finish: "tool-calls" } })
        expect(out).toContain("mid-loop in an autonomous task")
      }),
    ),
  )

  it.live("appends toolResultContinueReminder when lastMessageInfo is tool", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const reg = yield* TaskRegistry.Service
        const sess = yield* session.create({ title: "Test" })
        yield* reg.create({ session_id: sess.id, summary: "Some task" })

        const { text: out } = yield* cp.renderRebuildContext(sess.id, { lastMessageInfo: { role: "tool" } })
        expect(out).toContain("Tool results above are real history")
      }),
    ),
  )

  it.live("no reminder when lastMessageInfo is user", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const reg = yield* TaskRegistry.Service
        const sess = yield* session.create({ title: "Test" })
        yield* reg.create({ session_id: sess.id, summary: "Some task" })

        const { text: out } = yield* cp.renderRebuildContext(sess.id, { lastMessageInfo: { role: "user" } })
        expect(out).not.toContain("mid-loop in an autonomous task")
        expect(out).not.toContain("Tool results above are real history")
      }),
    ),
  )

  // Regression: F49+F50 made the main agent's lastUser.agentID = "main"
  // (rather than undefined). The runLoop's overflow path calls
  // renderRebuildContext({ agentID: lastUser.agentID }). A bare
  // `if (opts?.agentID) return ""` would treat main as a subagent here and
  // skip rebuild — fall through to F39 compaction → context loss after the
  // first trim. agentID="main" must produce the same output as the unset
  // case, while a real subagent id still returns empty.
  it.live("treats agentID='main' the same as no agentID; subagent ids return empty", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const reg = yield* TaskRegistry.Service
        const sess = yield* session.create({ title: "Test" })
        yield* reg.create({ session_id: sess.id, summary: "Refactor auth" })

        const { text: noArg } = yield* cp.renderRebuildContext(sess.id)
        const { text: mainArg } = yield* cp.renderRebuildContext(sess.id, { agentID: "main" })
        const { text: subagentArg } = yield* cp.renderRebuildContext(sess.id, { agentID: "explore-1" })

        expect(noArg).toContain("Tasks ledger")
        expect(mainArg).toBe(noArg)
        expect(subagentArg).toBe("")
      }),
    ),
  )
})

describe("rebuild_optional_total (optional aggregate budget)", () => {
  const ref = { providerID: ProviderID.make("test"), modelID: ModelID.make("test") }
  const filler = (label: string, count: number) =>
    Array.from({ length: count }, (_, i) => "- " + label + " entry " + i + " with a little padding text").join("\n")

  const seedUser = (session: SessionInterface, sessionID: SessionID, text: string) =>
    Effect.gen(function* () {
      const msg = yield* session.updateMessage({
        id: MessageID.ascending(),
        role: "user" as const,
        sessionID,
        agent: "build",
        model: ref,
        time: { created: Date.now() },
      })
      yield* session.updatePart({ id: PartID.ascending(), messageID: msg.id, sessionID, type: "text", text })
      return msg
    })

  const seedAssistant = (
    session: SessionInterface,
    sessionID: SessionID,
    parentID: MessageID,
    parts: { text?: string; tool?: { tool: string; input: Record<string, unknown> } }[],
  ) =>
    Effect.gen(function* () {
      const msg = yield* session.updateMessage({
        id: MessageID.ascending(),
        role: "assistant" as const,
        sessionID,
        agent: "build",
        parentID,
        providerID: ref.providerID,
        modelID: ref.modelID,
        mode: "build" as const,
        path: { cwd: "/tmp/example", root: "/tmp/example" },
        cost: 0,
        finish: parts.some((part) => part.tool) ? "tool-calls" : "stop",
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: Date.now(), completed: Date.now() + 1 },
      })
      for (const part of parts) {
        if (part.text !== undefined) {
          yield* session.updatePart({ id: PartID.ascending(), messageID: msg.id, sessionID, type: "text", text: part.text })
        }
        if (part.tool) {
          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: msg.id,
            sessionID,
            type: "tool",
            callID: "call-" + PartID.ascending(),
            tool: part.tool.tool,
            state: {
              status: "completed" as const,
              input: part.tool.input,
              output: "BODY",
              title: part.tool.tool,
              metadata: {},
              time: { start: 0, end: 1 },
            },
          })
        }
      }
      return msg
    })

  const writeMemory = (root: string, projectID: string, body: string) =>
    Effect.promise(async () => {
      const dir = path.join(root, "projects", projectID)
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, "MEMORY.md"), body)
    })

  it.live("absent cap renders every optional block; a cap above the whole optional total is byte-identical", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const cp = yield* SessionCheckpoint.Service
          const session = yield* Session.Service
          const memory = yield* Memory.Service
          const config = yield* Config.Service
          const sess = yield* session.create({ title: "Test" })
          const root = yield* memory.root()
          yield* writeMemory(
            root,
            Instance.project.id,
            "# Project memory\n\n## Deployment notes\n" +
              filler("deploy", 4) +
              "\n\n## Background\n" +
              filler("background", 4) +
              "\n",
          )

          const absent = yield* cp.renderRebuildContext(sess.id)
          expect(absent.text).toContain("deploy entry 3")
          expect(absent.text).toContain("background entry 3")
          expect(absent.text).not.toContain("rebuild_optional_total")

          yield* Effect.promise(() =>
            fs.writeFile(
              path.join(dir, "mimocode.json"),
              JSON.stringify({
                $schema: "https://opencode.ai/config.json",
                checkpoint: { push_caps: { rebuild_optional_total: 1_000_000 } },
              }),
            ),
          )
          yield* config.invalidate()
          const ample = yield* cp.renderRebuildContext(sess.id)
          expect(ample.text).toBe(absent.text)
        }),
      { outsideGit: true },
    ),
  )

  it.live("spends the pool in priority order and names every omitted section by path + heading", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const cp = yield* SessionCheckpoint.Service
          const session = yield* Session.Service
          const memory = yield* Memory.Service
          const sess = yield* session.create({ title: "Test" })
          const root = yield* memory.root()
          // The memory root is shared by every test in this file (project id is
          // the non-git `global`), so drop leftover memory files: this test
          // spends the whole pool on activity.
          yield* Effect.promise(() =>
            Promise.all([
              fs.rm(path.join(root, "global"), { recursive: true, force: true }).catch(() => undefined),
              fs.rm(path.join(root, "projects"), { recursive: true, force: true }).catch(() => undefined),
            ]),
          )
          yield* writeMemory(
            root,
            Instance.project.id,
            "# Project memory\n\n## Project context\n- tiny context line\n\n## Architecture decisions\n- tiny decision line\n",
          )
          const notes = path.join(root, "sessions", sess.id, "notes.md")
          const notesBody = Array.from(
            { length: 6 },
            (_, i) => "## [turn " + i + " · 2026-01-0" + (i + 1) + "T00:00:00Z]\n" + filler("note" + i, 12),
          ).join("\n\n")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.dirname(notes), { recursive: true })
            await fs.writeFile(notes, "# Session notes\n\n" + notesBody + "\n")
          })

          const { text } = yield* cp.renderRebuildContext(sess.id)
          // Project prose is allocated before notes, so both of its sections
          // survive a pool that cannot hold the whole notes file.
          expect(text).toContain("tiny context line")
          expect(text).toContain("tiny decision line")
          expect(text).not.toContain("note5 entry 11")
          // Each omitted block keeps a fetchable handle: path + heading.
          expect(text).toContain("- " + notes + " ## [turn 5")
          expect(text).toContain("rebuild_optional_total=200")
        }),
      { outsideGit: true, config: { checkpoint: { push_caps: { recent_user: 0, rebuild_optional_total: 200 } } } },
    ),
  )

  it.live("never trims protected Rules sections to satisfy the cap", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const cp = yield* SessionCheckpoint.Service
          const session = yield* Session.Service
          const memory = yield* Memory.Service
          const sess = yield* session.create({ title: "Test" })
          const root = yield* memory.root()
          const projectPath = path.join(root, "projects", Instance.project.id, "MEMORY.md")
          yield* writeMemory(
            root,
            Instance.project.id,
            "# Project memory\n\n## Rules\n- never rewrite a shipped migration\n\n## Deployment notes\n" +
              filler("deploy", 20) +
              "\n",
          )

          const { text } = yield* cp.renderRebuildContext(sess.id)
          expect(text).toContain("never rewrite a shipped migration")
          expect(text).not.toContain("deploy entry 0")
          expect(text).toContain("- " + projectPath + " ## Deployment notes")
        }),
      { outsideGit: true, config: { checkpoint: { push_caps: { recent_user: 0, rebuild_optional_total: 1 } } } },
    ),
  )

  it.live("mandatory state is never trimmed and an oversize reservation says so", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const cp = yield* SessionCheckpoint.Service
          const session = yield* Session.Service
          const memory = yield* Memory.Service
          const reg = yield* TaskRegistry.Service
          const sess = yield* session.create({ title: "Test" })
          yield* reg.create({ session_id: sess.id, summary: "Refactor auth" })
          const root = yield* memory.root()
          yield* writeMemory(
            root,
            Instance.project.id,
            "# Project memory\n\n## Deployment notes\n" + filler("deploy", 20) + "\n",
          )
          const checkpointFile = checkpointPath(sess.id)
          yield* Effect.promise(async () => {
            await fs.mkdir(path.dirname(checkpointFile), { recursive: true })
            await fs.writeFile(
              checkpointFile,
              "Topic: verifying /rebuild\n\n## §1 Active intent\nThe user is verifying /rebuild.\n",
            )
          })

          const { text } = yield* cp.renderRebuildContext(sess.id)
          // Mandatory blocks survive the one-token pool intact …
          expect(text).toContain("Refactor auth")
          expect(text).toContain("The user is verifying /rebuild.")
          // … the render stays usable, so the caller's existing compaction
          // fallback is never triggered by an optional cap …
          expect(text).not.toBe("")
          // … and the oversize diagnostic names the cap and the reservation.
          expect(text).toContain("rebuild_optional_total=1")
          expect(text).toContain("Mandatory state (~")
          expect(text).toContain("protected state was never trimmed")
        }),
      { outsideGit: true, config: { checkpoint: { push_caps: { recent_user: 0, rebuild_optional_total: 1 } } } },
    ),
  )

  it.live("recent activity keeps the newest lines and names the dropped message range", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const cp = yield* SessionCheckpoint.Service
          const session = yield* Session.Service
          const reg = yield* TaskRegistry.Service
          const memory = yield* Memory.Service
          const sess = yield* session.create({ title: "Test" })
          yield* reg.create({ session_id: sess.id, summary: "Keep the ledger" })
          const root = yield* memory.root()
          // Memory files leak across tests in this file (shared memory root), and
          // an optional memory block would eat the small pool this test spends on
          // activity.
          yield* Effect.promise(() =>
            Promise.all([
              fs.rm(path.join(root, "global"), { recursive: true, force: true }).catch(() => undefined),
              fs.rm(path.join(root, "projects"), { recursive: true, force: true }).catch(() => undefined),
            ]),
          )

          const covered = yield* seedUser(session, sess.id, "start the run")
          yield* seedAssistant(session, sess.id, covered.id, [{ text: filler("oldest", 40) }])
          yield* seedAssistant(session, sess.id, covered.id, [{ text: filler("second", 40) }])
          const newest = yield* seedAssistant(session, sess.id, covered.id, [
            { tool: { tool: "bash", input: { command: "bun test" } } },
          ])

          const { text } = yield* cp.renderRebuildContext(sess.id, {
            digestUpTo: newest.id,
            boundary: covered.id,
          })
          expect(text).toContain("# Recent activity")
          expect(text).toContain('bash(command="bun test")')
          expect(text).not.toContain("oldest")
          expect(text).toContain("earlier activity line")
          expect(text).toContain("history tool")
        }),
      { outsideGit: true, config: { checkpoint: { push_caps: { recent_user: 0, rebuild_optional_total: 100 } } } },
    ),
  )
})

describe("budgetProse", () => {
  const bulk = (label: string) =>
    Array.from({ length: 30 }, (_, i) => "- " + label + " " + i).join("\n")

  test("a heading inside a code fence is not a section", () => {
    const { sections } = splitProseSections("# M\n\n## Notes\n```sh\n## not a heading\n```\n")
    expect(sections.map((section) => section.heading)).toEqual(["## Notes"])
    expect(sections[0]!.body).toContain("## not a heading")
  })

  test("keeps the file verbatim when the optional sections fit, and names dropped headings otherwise", () => {
    const text = "# M\n\n## Rules\n- keep it\n\n## A\n" + bulk("a") + "\n\n## B\n" + bulk("b") + "\n"
    const ample = budgetProse({ text, path: "/tmp/example/MEMORY.md", pool: 10_000 })
    expect(ample.text).toBe(text)
    expect(ample.omitted).toEqual([])

    const tight = budgetProse({ text, path: "/tmp/example/MEMORY.md", pool: 1 })
    expect(tight.text).toContain("- keep it")
    expect(tight.text).not.toContain("- a 0")
    expect(tight.text).toContain("- /tmp/example/MEMORY.md ## A")
    expect(tight.text).toContain("- /tmp/example/MEMORY.md ## B")
    expect(tight.omitted).toEqual(["## A", "## B"])
  })

  test("a headingless file is one block: kept whole or replaced by its path handle", () => {
    const text = "- one preference with no heading"
    expect(budgetProse({ text, path: "/tmp/example/notes.md", pool: 100 }).text).toBe(text)
    const dropped = budgetProse({ text, path: "/tmp/example/notes.md", pool: 1 })
    expect(dropped.text).toContain("- /tmp/example/notes.md (whole file)")
    expect(dropped.omitted).toEqual(["(whole file)"])
  })

  test("only Rules/Constraints headings are protected, not headings mentioning rules", () => {
    expect(isProtectedHeading("## Rules")).toBe(true)
    expect(isProtectedHeading("## Rule")).toBe(true)
    expect(isProtectedHeading("## Constraints")).toBe(true)
    expect(isProtectedHeading("  ## constraint")).toBe(true)
    expect(isProtectedHeading("## Notes about rules")).toBe(false)
    expect(isProtectedHeading("### Rules")).toBe(false)
    expect(isProtectedHeading("## Ruleset")).toBe(false)
    expect(isProtectedHeading("## House constraints")).toBe(false)
  })

  test("a notes file does not protect Rules headings", () => {
    const text = "# Notes\n\n## Rules\n" + bulk("rule") + "\n\n## A\n" + bulk("a") + "\n"
    const fit = budgetProse({ text, path: "/tmp/example/notes.md", pool: 1 })
    expect(fit.text).not.toContain("- rule 0")
    expect(fit.omitted).toEqual(["## Rules", "## A"])
    expect(fit.text).toContain("- /tmp/example/notes.md ## Rules")
  })
})
