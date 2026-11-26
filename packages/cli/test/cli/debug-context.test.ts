import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import path from "node:path"
import type { Config } from "../../src/config"
import { contextUsage, formatContextUsage } from "../../src/cli/cmd/debug/context"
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
    "last request        input 41,203 / cached 38,912 / output 812   (used 41,903 / remaining before compaction 858,097)",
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
    "last request        input 41,203 / cached 38,912 / output 812   (used 950,000)",
  ])
})

async function runContext(
  config: Config.Info,
  {
    args = [],
    catalog,
    sessionID,
    fixture,
  }: {
    args?: string[]
    catalog?: Record<string, unknown>
    sessionID?: string
    fixture?: (home: string) => Promise<void> | void
  } = {},
) {
  await using tmp = await tmpdir()
  await fixture?.(tmp.path)
  const catalogPath = catalog ? path.join(tmp.path, "models.json") : undefined
  if (catalogPath) await Bun.write(catalogPath, JSON.stringify(catalog))
  const entry = path.resolve(import.meta.dir, "../../src/index.ts")
  const command = [process.execPath, "run", "--conditions=browser", entry, ...args, "debug", "context"]
  if (sessionID) command.push(sessionID)
  const child = Bun.spawn(command, {
    cwd: tmp.path,
    env: {
      PATH: process.env.PATH,
      HOME: tmp.path,
      USERPROFILE: tmp.path,
      MIMOCODE_HOME: tmp.path,
      MIMOCODE_DB: fixture ? path.join(tmp.path, "mimocode.db") : ":memory:",
      MIMOCODE_CONFIG_CONTENT: JSON.stringify(config),
      MIMOCODE_DISABLE_PROJECT_CONFIG: "1",
      MIMOCODE_DISABLE_MODELS_FETCH: "1",
      MIMOCODE_MODELS_PATH: catalogPath,
      MIMOCODE_TEST_MANAGED_CONFIG_DIR: tmp.path,
    },
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(25_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(code, stderr).toBe(0)
  return stdout
}

function seedSessions(home: string, sessions: { id: string; input: number; archived?: boolean }[]) {
  const db = new Database(path.join(home, "mimocode.db"))
  try {
    db.run(
      "CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, parent_id TEXT, time_archived INTEGER, time_updated INTEGER)",
    )
    db.run("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, agent_id TEXT, time_created INTEGER, data TEXT)")
    const insertSession = db.prepare("INSERT INTO session VALUES (?, ?, ?, NULL, ?, ?)")
    const insertMessage = db.prepare("INSERT INTO message VALUES (?, ?, 'main', ?, ?)")
    for (const [index, session] of sessions.entries()) {
      insertSession.run(session.id, "test-project", home, session.archived ? index + 1 : null, index + 1)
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
  let automaticDirectory = ""
  let explicitDirectory = ""
  const sessions = [
    { id: "ses_older", input: 100 },
    { id: "ses_recent", input: 200 },
    { id: "ses_archived", input: 300, archived: true },
  ]
  const [automatic, explicit] = await Promise.all([
    runContext({}, {
      fixture(home) {
        automaticDirectory = home
        seedSessions(home, sessions)
      },
    }),
    runContext({}, {
      sessionID: "ses_archived",
      fixture(home) {
        explicitDirectory = home
        seedSessions(home, sessions)
      },
    }),
  ])
  expect(automatic).toContain(`session             ses_recent (automatic) in ${automaticDirectory}`)
  expect(automatic).toContain("last request        input 200 /")
  expect(explicit).toContain(`session             ses_archived (explicit, archived) in ${explicitDirectory}`)
  expect(explicit).toContain("last request        input 300 /")
}, 30_000)

test("marks rebuild files at their cap and reports when the reader truncates them", async () => {
  const stdout = await runContext(
    { checkpoint: { push_caps: { memory: 9_000, global: 10_000 } } },
    {
      async fixture(home) {
        seedSessions(home, [{ id: "ses_example", input: 100 }])
        const memory = path.join(home, "data", "memory")
        const text = "漢字".repeat(5_000)
        await Promise.all([
          Bun.write(path.join(memory, "projects", "test-project", "MEMORY.md"), text),
          Bun.write(path.join(memory, "global", "MEMORY.md"), text),
        ])
      },
    },
  )
  expect(stdout).toMatch(/^rebuild dump .*10,000 \(global, at cap 10,000\).*\(project, truncated from 10,000, cap 9,000\)/m)
}, 30_000)

test("uses provider defaults for a configured model without a limit", async () => {
  const stdout = await runContext({
    model: "test/custom-model",
    provider: { test: { models: { "custom-model": {} } } },
  })
  expect(stdout).toContain("window              1,000,000")
  expect(stdout).toContain("compaction trigger  900,000")
}, 30_000)

test("reports the base model limit for a generated catalog mode", async () => {
  const stdout = await runContext(
    { model: "test/catalog-model-fast" },
    {
      catalog: {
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
      },
    },
  )
  expect(stdout).toContain("window              320,000")
  expect(stdout).toContain("compaction trigger  288,000")
}, 30_000)

test("applies --pure before the read-only command resolves config", async () => {
  const stdout = await runContext(
    {
      model: "test/model-{env:MIMOCODE_PURE}",
      provider: { test: { models: { "model-1": { limit: { context: 200_000, output: 32_000 } } } } },
    },
    { args: ["--pure"] },
  )
  expect(stdout).toContain("window              200,000")
}, 30_000)
