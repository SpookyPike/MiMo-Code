import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import { EOL } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import z from "zod"
import { Config } from "@/config"
import { Flag } from "@/flag/flag"
import { Global } from "@/global"
import { Provider } from "@/provider"
import { ModelsDev } from "@/provider/models"
import { ModelID, ProviderID } from "@/provider/schema"
import { Instruction } from "@/session/instruction"
import { MessageV2 } from "@/session/message-v2"
import { compactionTokenCount, contextWindow } from "@/session/overflow"
import { readRebuildFiles, rebuildFilePaths } from "@/session/rebuild-files"
import { ProjectID } from "@/project/schema"
import { SessionID } from "@/session/schema"
import { Database } from "@/storage"
import { openReadonly } from "@/storage/read-sqlite"
import { estimate } from "@/util/token"
import { cmd } from "../cmd"

type WindowInput = Parameters<typeof contextWindow>[0]
type Usage = MessageV2.Assistant["tokens"]

export function contextUsage(input: { cfg: Config.Info; model?: WindowInput["model"]; usage?: Usage }) {
  const limits = input.model ? contextWindow({ cfg: input.cfg, model: input.model }) : undefined
  const window = limits?.hard || undefined
  const effective = window == null ? undefined : limits?.effective
  const trigger = window == null ? undefined : limits?.usable
  const automaticCompaction = input.cfg.compaction?.auto !== false
  const limitsReport = { window, effective, trigger, automaticCompaction }
  const usage = input.usage
  if (!usage) return { ...limitsReport, last: undefined }
  // Persisted usage splits cache and reasoning out of the provider's input and output totals.
  const tokensIn = usage.input + usage.cache.read + usage.cache.write
  const tokensOut = usage.output + usage.reasoning
  const used = compactionTokenCount(usage)
  return {
    ...limitsReport,
    last: {
      input: tokensIn,
      cached: usage.cache.read,
      output: tokensOut,
      used,
      remaining: automaticCompaction && trigger != null ? Math.max(0, trigger - used) : undefined,
    },
  }
}

const SessionRow = z.object({
  id: SessionID.zod,
  project_id: ProjectID.zod,
  directory: z.string(),
  time_archived: z.number().nullable(),
})
const ModelRef = MessageV2.User.shape.model.pick({ providerID: true, modelID: true })
const UsageRow = MessageV2.Assistant.pick({ providerID: true, modelID: true, agent: true, tokens: true })
const ToolDescriptions = z.array(z.object({ description: z.string().optional() }))

function parseJSON<T>(schema: z.ZodType<T>, value: unknown): T | undefined {
  if (typeof value !== "string") return undefined
  const parsed = schema.safeParse(JSON.parse(value))
  return parsed.success ? parsed.data : undefined
}

export function readSession(databasePath: string, directory: string, worktree: string, sessionID?: string) {
  if (databasePath === ":memory:" || !existsSync(databasePath)) return
  const file = realpathSync(databasePath)
  const wal = statSync(file + "-wal", { throwIfNoEntry: false })
  const shm = existsSync(file + "-shm")
  // An ordinary read-only open can create WAL sidecars and update the WAL index.
  const immutable = !wal || !shm
  if (immutable && (wal?.size || existsSync(file + "-journal"))) return "unavailable" as const
  const db = openReadonly(file, immutable ? "immutable" : "readonly_shm")
  try {
    db.get("BEGIN")
    if (!db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session'")) return
    const row = SessionRow.safeParse(
      sessionID != null
        ? db.get("SELECT id, project_id, directory, time_archived FROM session WHERE id = ?", sessionID)
        : db.get(
            `SELECT id, project_id, directory, time_archived FROM session
             WHERE directory IN (?, ?) AND parent_id IS NULL AND time_archived IS NULL
             ORDER BY time_updated DESC, id DESC LIMIT 1`,
            directory,
            worktree,
          ),
    )
    if (!row.success) return
    const session = row.data
    const modelRow = db.get(
      `SELECT json_extract(data, '$.model') AS model, json_extract(data, '$.agent') AS agent FROM message
       WHERE session_id = ? AND agent_id = 'main' AND json_extract(data, '$.role') = 'user'
       ORDER BY time_created DESC, id DESC LIMIT 1`,
      session.id,
    ) as { model: string | null; agent: string | null } | null
    const usageRow = db.get(
      `SELECT data FROM message
       WHERE session_id = ? AND agent_id = 'main' AND json_extract(data, '$.role') = 'assistant'
         AND NOT coalesce(json_extract(data, '$.summary'), 0)
         AND coalesce(json_extract(data, '$.tokens.total'), 0) + coalesce(json_extract(data, '$.tokens.input'), 0)
           + coalesce(json_extract(data, '$.tokens.output'), 0) + coalesce(json_extract(data, '$.tokens.reasoning'), 0)
           + coalesce(json_extract(data, '$.tokens.cache.read'), 0) + coalesce(json_extract(data, '$.tokens.cache.write'), 0) > 0
       ORDER BY time_created DESC, id DESC LIMIT 1`,
      session.id,
    ) as { data: string } | null
    const last = parseJSON(UsageRow, usageRow?.data)
    const model = parseJSON(ModelRef, modelRow?.model) ?? last
    const agent = modelRow?.agent ?? last?.agent
    const snapshot = agent && db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session_prefix_snapshot'")
      ? (db.get(
          `SELECT snapshot.tools FROM session_prefix_snapshot AS snapshot
           JOIN message AS watermark ON watermark.id = snapshot.watermark_message_id
             AND watermark.session_id = snapshot.session_id
           WHERE snapshot.session_id = ? AND snapshot.tools IS NOT NULL AND watermark.agent_id = 'main'
             AND json_extract(watermark.data, '$.agent') = ?
           ORDER BY snapshot.updated_at DESC LIMIT 1`,
          session.id,
          agent,
        ) as { tools: string } | null)
      : undefined
    return { ...session, model, usage: last?.tokens, tools: parseJSON(ToolDescriptions, snapshot?.tools) }
  } finally {
    db.close()
  }
}

function worktreeRoot(directory: string): string {
  for (let dir = directory; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git"))) return dir
    if (dir === path.dirname(dir)) return directory
  }
}

export async function localModel(
  cfg: Config.Info,
  model?: z.infer<typeof ModelRef>,
  getCatalog = ModelsDev.get,
): Promise<WindowInput["model"] | undefined> {
  if (!model && cfg.model) {
    const [provider, ...id] = cfg.model.split("/")
    if (provider && id.length) model = { providerID: ProviderID.make(provider), modelID: ModelID.make(id.join("/")) }
  }
  if (!model) return
  const { providerID, modelID } = model
  const configured = cfg.provider?.[providerID]?.models?.[modelID]
  const catalogProvider = (await getCatalog())[providerID]
  const catalogModels = catalogProvider ? Provider.fromModelsDevProvider(catalogProvider).models : undefined
  const catalogLimit = catalogModels?.[configured?.id ?? modelID]?.limit
  const limit = configured ? Provider.configuredModelLimit(configured.limit, catalogLimit) : catalogLimit
  if (!limit) return
  return { id: modelID, providerID, limit }
}

export async function formatRebuildLine(cfg: Config.Info, paths: ReturnType<typeof rebuildFilePaths>) {
  const project = existsSync(paths.project) ? paths.project : path.join(path.dirname(paths.project), "memory.md")
  const files = await readRebuildFiles(cfg, { ...paths, project })
  const sizes = Object.entries(files)
    .map(([label, file]) => {
      const size = count(estimate(file?.text.trim() ?? ""))
      if (!file) return `${size} (${label})`
      if (file.truncated) {
        return `${size} (${label}, truncated from ${count(file.totalTokens)}, cap ${count(file.budgetTokens)})`
      }
      const cap = file.totalTokens === file.budgetTokens ? `, at cap ${count(file.budgetTokens)}` : ""
      return `${size} (${label}${cap})`
    })
    .join(" + ")
  return `rebuild dump        ${sizes}`
}

const format = new Intl.NumberFormat("en-US")
const count = (value: number) => format.format(value)

export function formatSessionLine(
  session: z.infer<typeof SessionRow> | undefined,
  sessionID: string | undefined,
  missing: string,
) {
  const selection = sessionID == null ? "automatic" : "explicit"
  const identity = session
    ? `${session.id} (${selection}${session.time_archived == null ? "" : ", archived"}) in ${session.directory}`
    : [sessionID, `(${selection})`, missing].filter(Boolean).join(" ")
  return `session             ${identity}`
}

export function formatContextUsage(usage: ReturnType<typeof contextUsage>, missing: string) {
  const { window, effective, trigger, automaticCompaction, last } = usage
  const modelUnavailable = "unavailable (model limit unknown)"
  const formatLimit = (value?: number) => (value == null ? modelUnavailable : count(value))
  const remaining = automaticCompaction && last ? ` / remaining before compaction ${formatLimit(last.remaining)}` : ""
  // Two denominators, both true and neither labelled in the TUI: the sidebar shows the
  // fill of the working window, the footer the fill toward the compaction trigger.
  // Print both here so the two on-screen numbers can be mapped onto one report.
  const share = (of?: number) =>
    of == null || of === 0 || !last ? "" : ` = ${Math.round((last.used / of) * 100)}% of ${count(of)}`
  const fill = last ? `${share(effective)}${automaticCompaction ? share(trigger) : ""}` : ""
  const request = last
    ? `input ${count(last.input)} / cached ${count(last.cached)} / output ${count(last.output)}` +
      `   (used ${count(last.used)}${fill}${remaining})`
    : missing
  return [
    `window              ${formatLimit(window)}`,
    `effective           ${formatLimit(effective)}`,
    `compaction trigger  ${formatLimit(trigger)}${automaticCompaction ? "" : " (automatic compaction disabled)"}`,
    `last request        ${request}`,
  ]
}

const MIMO_PROCESS = /(?:^|[\/\s])(mimo|mimo-embedding|mimo-embedding-experiment)(?:\s|$)/

/**
 * Start time of the running mimo process that most likely owns the reported session,
 * or undefined when none is detectable. The harness loads its configuration once at
 * startup, so a long-lived server can be using a snapshot that predates the file this
 * command just read.
 *
 * Best effort by design: the process table cannot say which of several agents serves a
 * given session, so this prefers one whose cwd contains the session directory and falls
 * back to the oldest. When it finds nothing older than the config it stays silent, which
 * means "no evidence of a stale snapshot", NOT "every server is current". The
 * authoritative answer needs the server to report its own resolved config.
 */
export function runningServerStartMs(procRoot = "/proc", preferCwd?: string): number | undefined {
  let pids: string[]
  try {
    pids = readdirSync(procRoot).filter((name) => /^\d+$/.test(name))
  } catch {
    return undefined
  }
  const candidates: { started: number; cwd?: string }[] = []
  for (const pid of pids) {
    if (Number(pid) === process.pid) continue
    let cmdline: string
    try {
      cmdline = readFileSync(path.join(procRoot, pid, "cmdline"), "utf8").replace(/\0/g, " ").trim()
    } catch {
      continue
    }
    if (!MIMO_PROCESS.test(cmdline)) continue
    let started: number
    try {
      // procfs stamps the directory at process creation, which is the start time.
      started = statSync(path.join(procRoot, pid)).mtimeMs
    } catch {
      continue
    }
    let cwd: string | undefined
    try {
      cwd = realpathSync(path.join(procRoot, pid, "cwd"))
    } catch {}
    candidates.push({ started, cwd })
  }
  if (candidates.length === 0) return undefined
  // Prefer the server that owns the session being reported: several agents run on this
  // box, and the oldest one's age would be a true number about the wrong process.
  if (preferCwd) {
    const owner = candidates
      .filter((c) => c.cwd !== undefined && (preferCwd === c.cwd || preferCwd.startsWith(c.cwd + path.sep)))
      .sort((a, b) => a.started - b.started)[0]
    if (owner) return owner.started
  }
  return candidates.sort((a, b) => a.started - b.started)[0].started
}

/**
 * A warning line when the on-disk config is NEWER than the running server's snapshot,
 * or undefined when there is nothing to warn about (including "cannot tell").
 * Pure, so the rule is testable without a process table.
 */
export function configStaleness(input: { configMtimeMs?: number; serverStartedAtMs?: number }): string | undefined {
  const { configMtimeMs, serverStartedAtMs } = input
  if (configMtimeMs === undefined || serverStartedAtMs === undefined) return undefined
  if (configMtimeMs <= serverStartedAtMs) return undefined
  const delta = configMtimeMs - serverStartedAtMs
  const gap = delta >= 3_600_000 ? `${(delta / 3_600_000).toFixed(1)}h` : `${Math.max(1, Math.round(delta / 60_000))}m`
  return (
    `config              changed ${gap} after the running server started — these figures are the file's, ` +
    `not the server's; restart to apply it`
  )
}

export function configPath(): string | undefined {
  return ["mimocode.jsonc", "mimocode.json", "config.json"]
    .map((file) => path.join(Global.Path.config, file))
    .find((file) => existsSync(file))
}

export const ContextCommand = cmd({
  command: "context [sessionID]",
  describe: "show context-window usage for a session (defaults to the latest unarchived root session here)",
  builder: (yargs) => yargs.positional("sessionID", { type: "string", describe: "session ID to inspect" }),
  async handler({ sessionID }) {
    const directory = process.cwd()
    const worktree = worktreeRoot(directory)
    const stored = readSession(Database.Path, directory, worktree, sessionID)
    const session = stored === "unavailable" ? undefined : stored
    const selectedDirectory = session?.directory ?? directory
    const ctx = { directory: selectedDirectory, worktree: worktreeRoot(selectedDirectory) }
    const { cfg, instructions } = await Effect.runPromise(
      Effect.gen(function* () {
        const cfg = yield* Config.Service.use((svc) => svc.getLocal(ctx))
        const paths = Flag.MIMOCODE_DISABLE_INSTRUCTIONS ? [] : yield* Instruction.localPaths(cfg, ctx)
        const files = yield* Effect.forEach(paths, Instruction.readLocal, { concurrency: 8 })
        return { cfg, instructions: files.reduce((sum, text) => sum + estimate(text), 0) }
      }).pipe(Effect.provide(Config.defaultLayer), Effect.provide(AppFileSystem.defaultLayer)),
    )
    const [model, rebuild] = await Promise.all([
      localModel(cfg, session?.model),
      session ? formatRebuildLine(cfg, rebuildFilePaths(session.id, session.project_id)) : undefined,
    ])
    const usage = contextUsage({ cfg, model, usage: session?.usage })
    const missing =
      stored === "unavailable"
        ? "unavailable (session database)"
        : session
          ? "unavailable"
          : sessionID != null
            ? "unavailable (session not found)"
            : "unavailable (no session)"
    const tools = session?.tools?.reduce((sum, tool) => sum + estimate(tool.description ?? ""), 0)
    const toolDescriptions =
      tools == null ? "tool descriptions unavailable (assembled per request)" : `${count(tools)} (tool descriptions)`
    const cfgFile = configPath()
    const stale = configStaleness({
      configMtimeMs: cfgFile ? statSync(cfgFile).mtimeMs : undefined,
      serverStartedAtMs: runningServerStartMs(undefined, selectedDirectory),
    })
    process.stdout.write(
      [
        formatSessionLine(session, sessionID, missing),
        ...formatContextUsage(usage, missing),
        rebuild ?? `rebuild dump        ${missing}`,
        `instructions        ${count(instructions)} (local instructions) + ${toolDescriptions}`,
        ...(stale ? [stale] : []),
      ].join(EOL) + EOL,
    )
  },
})
