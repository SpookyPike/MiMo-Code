import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { Config } from "../../src/config"
import {
  configPath,
  configStaleness,
  contextUsage,
  formatContextUsage,
  runningServers,
  formatRebuildLine,
  formatSessionLine,
  localModel,
  readSession,
} from "../../src/cli/cmd/debug/context"
import { prepareCliStartup } from "../../src/cli/read-only"
import { validateCatalog } from "../../src/provider/models-schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { isOverflow } from "../../src/session/overflow"
import { tmpdir } from "../fixture/fixture"

const model = {
  providerID: ProviderID.make("test"),
  id: ModelID.make("model"),
  limit: { context: 1_000_000, output: 32_000 },
}
const usage = {
  input: 2_189,
  output: 700,
  reasoning: 112,
  cache: { read: 38_912, write: 102 },
}

test("reports the provider request and remaining room before compaction", () => {
  const result = contextUsage({ cfg: {}, model, usage })
  expect(result).toEqual({
    window: 1_000_000,
    effective: 1_000_000,
    trigger: 900_000,
    automaticCompaction: true,
    last: { input: 41_203, cached: 38_912, output: 812, used: 41_903, remaining: 858_097 },
  })
  expect(formatContextUsage(result, "unavailable")).toEqual([
    "window              1,000,000",
    "effective           1,000,000",
    "compaction trigger  900,000",
    "last request        input 41,203 / cached 38,912 / output 812   (used 41,903 = 4% of 1,000,000 = 5% of 900,000 / remaining before compaction 858,097)",
  ])
})

test("honors the configured budget and provider total", () => {
  const result = contextUsage({
    cfg: { compaction: { max_context: "50%" } },
    model: { ...model, limit: { ...model.limit, input: 800_000 } },
    usage: { ...usage, total: 43_000 },
  })
  expect(result.window).toBe(800_000)
  expect(result.effective).toBe(400_000)
  expect(result.trigger).toBe(360_000)
  expect(result.last?.used).toBe(43_000)
  expect(result.last?.remaining).toBe(317_000)
})

test("preserves known limits and explains unknown limits when usage is absent", () => {
  expect(contextUsage({ cfg: {}, model })).toEqual({
    window: 1_000_000,
    effective: 1_000_000,
    trigger: 900_000,
    automaticCompaction: true,
    last: undefined,
  })
  expect(formatContextUsage(contextUsage({ cfg: {} }), "unavailable (no session)")).toEqual([
    "window              unavailable (model limit unknown)",
    "effective           unavailable (model limit unknown)",
    "compaction trigger  unavailable (model limit unknown)",
    "last request        unavailable (no session)",
  ])
})

test("matches overflow when reasoning is stored separately and total is absent", () => {
  const smallModel = { ...model, limit: { context: 112, output: 32 } }
  const cfg = { compaction: { max_context: 0 } }
  const tokens = { input: 80, output: 0, reasoning: 20, cache: { read: 0, write: 0 } }
  const result = contextUsage({ cfg, model: smallModel, usage: tokens })
  expect(result.trigger).toBe(100)
  expect(result.last).toMatchObject({ output: 20, used: 80, remaining: 20 })
  expect(isOverflow({ cfg, model: smallModel, tokens })).toBe(false)
})

test("labels disabled automatic compaction and omits remaining headroom", () => {
  const cfg = { compaction: { auto: false } }
  const tokens = { ...usage, total: 950_000 }
  const result = contextUsage({ cfg, model, usage: tokens })
  expect(isOverflow({ cfg, model, tokens })).toBe(false)
  expect(result.last?.remaining).toBeUndefined()
  expect(formatContextUsage(result, "unavailable")).toEqual([
    "window              1,000,000",
    "effective           1,000,000",
    "compaction trigger  900,000 (automatic compaction disabled)",
    "last request        input 41,203 / cached 38,912 / output 812   (used 950,000 = 95% of 1,000,000)",
  ])
})

function seedSessions(databasePath: string, directory: string, sessions: { id: string; input: number; archived?: boolean }[]) {
  const db = new Database(databasePath)
  try {
    db.run(
      "CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, parent_id TEXT, time_archived INTEGER, time_updated INTEGER)",
    )
    db.run("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, agent_id TEXT, time_created INTEGER, data TEXT)")
    const insertSession = db.prepare("INSERT INTO session VALUES (?, ?, ?, NULL, ?, ?)")
    const insertMessage = db.prepare("INSERT INTO message VALUES (?, ?, 'main', ?, ?)")
    for (const [index, session] of sessions.entries()) {
      insertSession.run(session.id, "test-project", directory, session.archived ? index + 1 : null, index + 1)
      insertMessage.run(
        `msg_${index}`,
        session.id,
        index + 1,
        JSON.stringify({
          role: "assistant",
          providerID: model.providerID,
          modelID: model.id,
          agent: "build",
          tokens: { ...usage, input: session.input, cache: { read: 0, write: 0 } },
        }),
      )
    }
  } finally {
    db.close()
  }
}

test("identifies the automatic selection and allows an explicit archived session", async () => {
  await using tmp = await tmpdir()
  const databasePath = path.join(tmp.path, "mimocode.db")
  seedSessions(databasePath, tmp.path, [
    { id: "ses_older", input: 100 },
    { id: "ses_recent", input: 200 },
    { id: "ses_archived", input: 300, archived: true },
  ])
  const automatic = readSession(databasePath, tmp.path, tmp.path)
  const sessionID = "ses_archived"
  const explicit = readSession(databasePath, tmp.path, tmp.path, sessionID)
  if (!automatic || automatic === "unavailable" || !explicit || explicit === "unavailable") {
    throw new Error("Expected both fixture sessions to be readable")
  }
  expect(formatSessionLine(automatic, undefined, "unavailable")).toBe(
    `session             ses_recent (automatic) in ${tmp.path}`,
  )
  expect(formatContextUsage(contextUsage({ cfg: {}, usage: automatic.usage }), "unavailable")[3]).toContain(
    "last request        input 200 /",
  )
  expect(formatSessionLine(explicit, sessionID, "unavailable")).toBe(
    `session             ses_archived (explicit, archived) in ${tmp.path}`,
  )
  expect(formatContextUsage(contextUsage({ cfg: {}, usage: explicit.usage }), "unavailable")[3]).toContain(
    "last request        input 300 /",
  )
})

test("marks rebuild files at their cap and reports when the reader truncates them", async () => {
  await using tmp = await tmpdir()
  const files = {
    checkpoint: path.join(tmp.path, "checkpoint.md"),
    global: path.join(tmp.path, "global.md"),
    project: path.join(tmp.path, "MEMORY.md"),
    notes: path.join(tmp.path, "notes.md"),
  }
  const text = "漢字".repeat(5_000)
  await Promise.all([Bun.write(files.project, text), Bun.write(files.global, text)])
  const line = await formatRebuildLine({ checkpoint: { push_caps: { memory: 9_000, global: 10_000 } } }, files)
  expect(line).toMatch(/^rebuild dump .*10,000 \(global, at cap 10,000\).*\(project, truncated from 10,000, cap 9,000\)/)
})

test("uses provider defaults for a configured model without a limit", async () => {
  const cfg = {
    model: "test/custom-model",
    provider: { test: { models: { "custom-model": {} } } },
  }
  const resolved = await localModel(cfg, undefined, async () => ({}))
  const lines = formatContextUsage(contextUsage({ cfg, model: resolved }), "unavailable")
  expect(lines).toContain("window              1,000,000")
  expect(lines).toContain("compaction trigger  900,000")
})

test("reports the base model limit for a generated catalog mode", async () => {
  const cfg = { model: "test/catalog-model-fast" }
  const catalog = validateCatalog({
    test: {
      id: "test",
      name: "Test",
      env: [],
      models: {
        "catalog-model": {
          id: "catalog-model",
          name: "Catalog Model",
          limit: { context: 320_000, output: 32_000 },
          experimental: { modes: { fast: {} } },
        },
      },
    },
  })
  const resolved = await localModel(cfg, undefined, async () => catalog)
  const lines = formatContextUsage(contextUsage({ cfg, model: resolved }), "unavailable")
  expect(lines).toContain("window              320,000")
  expect(lines).toContain("compaction trigger  288,000")
})

test("applies --pure before the read-only command resolves config", async () => {
  await using tmp = await tmpdir()
  const keys = ["MIMOCODE_PURE", "MIMOCODE_CONFIG_CONTENT"] as const
  const saved = keys.map((key) => [key, process.env[key]] as const)
  try {
    delete process.env.MIMOCODE_PURE
    process.env.MIMOCODE_CONFIG_CONTENT = JSON.stringify({
      model: "test/model-{env:MIMOCODE_PURE}",
      provider: { test: { models: { "model-1": { limit: { context: 200_000, output: 32_000 } } } } },
    })
    expect(prepareCliStartup({ pure: true }, true)).toBe(false)
    const cfg = await Effect.runPromise(
      Config.Service.use((svc) => svc.getLocal({ directory: tmp.path, worktree: tmp.path })).pipe(
        Effect.provide(Config.defaultLayer),
      ),
    )
    const resolved = await localModel(cfg, undefined, async () => ({}))
    expect(formatContextUsage(contextUsage({ cfg, model: resolved }), "unavailable")).toContain(
      "window              200,000",
    )
  } finally {
    for (const [key, value] of saved) {
      if (value == null) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test("warns when the config on disk is newer than a running server", () => {
  const hour = 3_600_000
  const started = 1_000 * hour
  // newer by 8.5h — the case measured on this machine: a budget added after startup
  expect(configStaleness({ configMtimeMs: started + 8.5 * hour, serverStarts: [started] })).toBe(
    "config              changed 8.5h after the oldest running server started — 1 server holds an older snapshot; " +
      "these figures are the file's, not theirs; restart to apply it",
  )
  // two stale servers are named as two
  expect(configStaleness({ configMtimeMs: started + hour, serverStarts: [started, started + 1] })).toContain(
    "2 servers hold an older snapshot",
  )
  // a server that started AFTER the config is not stale
  expect(configStaleness({ configMtimeMs: started - hour, serverStarts: [started] })).toBeUndefined()
  expect(configStaleness({ configMtimeMs: started, serverStarts: [started] })).toBeUndefined()
  expect(configStaleness({ configMtimeMs: undefined, serverStarts: [started] })).toBeUndefined()
  expect(configStaleness({ configMtimeMs: started + hour, serverStarts: [] })).toBeUndefined()
  expect(configStaleness({ configMtimeMs: started + hour, serverStarts: undefined })).toBeUndefined()
  // sub-hour gaps read in minutes rather than "0.0h"
  expect(configStaleness({ configMtimeMs: started + 90_000, serverStarts: [started] })).toContain("changed 2m after")
})

test("cannot report a running server when the process table is unreadable", () => {
  expect(runningServers("/nonexistent-proc")).toEqual([])
})

test("a config path resolves to a file that exists", () => {
  const file = configPath()
  if (file !== undefined) expect(existsSync(file)).toBe(true)
})
