import { existsSync, realpathSync, statSync } from "node:fs"
import { EOL } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import z from "zod"
import { Config } from "@/config"
import { Flag } from "@/flag/flag"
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
  const request = last
    ? `input ${count(last.input)} / cached ${count(last.cached)} / output ${count(last.output)}` +
      `   (used ${count(last.used)}${remaining})`
    : missing
  return [
    `window              ${formatLimit(window)}`,
    `effective           ${formatLimit(effective)}`,
    `compaction trigger  ${formatLimit(trigger)}${automaticCompaction ? "" : " (automatic compaction disabled)"}`,
    `last request        ${request}`,
  ]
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
    process.stdout.write(
      [
        formatSessionLine(session, sessionID, missing),
        ...formatContextUsage(usage, missing),
        rebuild ?? `rebuild dump        ${missing}`,
        `instructions        ${count(instructions)} (local instructions) + ${toolDescriptions}`,
      ].join(EOL) + EOL,
    )
  },
})
