import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { inArray } from "drizzle-orm"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Database } from "../../src/storage"
import { History } from "../../src/history"
import { HistoryFtsTable } from "../../src/history/fts.sql"
import { MessageTable, PartTable, SessionTable } from "../../src/session/session.sql"
import { ProjectTable } from "../../src/project/project.sql"
import { Instance } from "../../src/project/instance"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import type { ProjectID } from "../../src/project/schema"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { findRepeatedFailure, retrieveFailure } from "../../src/session/semantic-failure"
import type { Interface as HistoryInterface } from "../../src/history/service"

const envKeys = ["MIMOCODE_SEMANTIC_ENABLED", "MIMOCODE_SEMANTIC_FAILURE", "MIMOCODE_SEMINDEX_HELPER"] as const
const envBefore = new Map(envKeys.map((key) => [key, process.env[key]]))

afterEach(() => {
  for (const key of envKeys) {
    const value = envBefore.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const it = testEffect(Layer.mergeAll(History.defaultLayer, CrossSpawnSpawner.defaultLayer))
const now = 1_700_000_000_000
const failureText = "Bash failed because the artifact registry request timed out after repeated retries."
const snippet = "artifact registry request timed out after repeated retries"

function tool(input: {
  tool?: string
  error?: string
  status?: "error" | "completed"
  metadata?: Record<string, unknown>
  inputComplete?: boolean
}) {
  const common = {
    id: PartID.ascending(),
    messageID: MessageID.ascending(),
    sessionID: SessionID.descending(),
    type: "tool" as const,
    tool: input.tool ?? "bash",
    callID: crypto.randomUUID(),
  }
  const state = input.status === "completed"
    ? { status: "completed" as const, input: {}, output: "completed", title: "bash", metadata: {}, time: { start: 1, end: 2 } }
    : { status: "error" as const, input: {}, error: input.error ?? "Error: command failed", inputComplete: input.inputComplete, metadata: input.metadata, time: { start: 1, end: 2 } }
  return MessageV2.ToolPart.parse({ ...common, state })
}

function messages(parts: MessageV2.Part[], sessionID = SessionID.descending()): MessageV2.WithParts[] {
  const info = { id: MessageID.ascending(), sessionID, role: "assistant" }
  return [{ info: info as unknown as MessageV2.Info, parts } as MessageV2.WithParts]
}

function candidate(input: { source: string; sessionID: string; messageID: string; text?: string; time?: number; rank?: number }) {
  const text = input.text ?? snippet
  return {
    source: input.source,
    text,
    signature: createHash("sha1").update(text, "utf8").digest("hex").slice(0, 12),
    rank: input.rank ?? 1,
    sessionID: input.sessionID,
    messageID: input.messageID,
    partID: input.source,
    time: input.time ?? now,
    kind: "assistant_text",
  }
}

async function writeHelper(dir: string, hits: ReturnType<typeof candidate>[], marker?: string) {
  const file = path.join(dir, "semantic-failure-helper.py")
  const markerLine = marker ? `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text('called')\n` : ""
  const candidates = JSON.stringify(hits)
  await Bun.write(file, `import json, sys\n${markerLine}request=json.load(sys.stdin)\nhits=json.loads(${JSON.stringify(candidates)})\nprint(json.dumps([hit for hit in hits if hit['source'] in request['allowed']][:request['limit']]))\n`)
  process.env.MIMOCODE_SEMINDEX_HELPER = file
}

function registerCleanup(input: { projectIDs?: string[]; sessionIDs?: string[]; messageIDs?: string[]; partIDs?: string[] }) {
  return Effect.addFinalizer(() => Effect.sync(() => Database.use((db) => {
    if (input.partIDs?.length) db.delete(HistoryFtsTable).where(inArray(HistoryFtsTable.part_id, input.partIDs)).run()
    if (input.partIDs?.length) db.delete(PartTable).where(inArray(PartTable.id, input.partIDs as PartID[])).run()
    if (input.messageIDs?.length) db.delete(MessageTable).where(inArray(MessageTable.id, input.messageIDs as MessageID[])).run()
    if (input.sessionIDs?.length) db.delete(SessionTable).where(inArray(SessionTable.id, input.sessionIDs as SessionID[])).run()
    if (input.projectIDs?.length) db.delete(ProjectTable).where(inArray(ProjectTable.id, input.projectIDs as ProjectID[])).run()
  })))
}

function seedHistory(input: { projectID: string; sessionID: string; messageID: string; partID: string; body?: string; projectDirectory: string }) {
  const body = input.body ?? failureText
  Database.use((db) => {
    db.insert(ProjectTable).values({
      id: input.projectID as ProjectID,
      worktree: input.projectDirectory,
      sandboxes: [],
      time_created: now,
      time_updated: now,
    }).onConflictDoNothing().run()
    db.insert(SessionTable).values({
      id: input.sessionID as SessionID,
      project_id: input.projectID as ProjectID,
      slug: "semantic-failure-fixture",
      directory: input.projectDirectory,
      title: "Synthetic failure history",
      version: "1",
      time_created: now,
      time_updated: now,
    }).run()
    db.insert(MessageTable).values({
      id: input.messageID as MessageID,
      session_id: input.sessionID as SessionID,
      agent_id: "main",
      data: { role: "assistant" } as never,
      time_created: now,
      time_updated: now,
    }).run()
    db.insert(PartTable).values({
      id: input.partID as PartID,
      session_id: input.sessionID as SessionID,
      message_id: input.messageID as MessageID,
      data: { type: "text", text: body } as never,
      time_created: now - 30_000,
      time_updated: now,
    }).run()
    db.insert(HistoryFtsTable).values({
      part_id: input.partID,
      session_id: input.sessionID,
      message_id: input.messageID,
      project_id: input.projectID,
      kind: "assistant_text",
      tool_name: null,
      body,
      body_idx: body,
      time_created: now,
    }).run()
  })
}

function enableFailure() {
  process.env.MIMOCODE_SEMANTIC_ENABLED = "true"
  process.env.MIMOCODE_SEMANTIC_FAILURE = "true"
}

describe("semantic failure retrieval", () => {
  describe("findRepeatedFailure", () => {
    test("requires two matching terminal errors and normalizes volatile details", () => {
      const first = tool({ error: "Error: ENOENT reading /home/alice/build/output.log request 1234567" })
      const second = tool({ error: "Error: ENOENT reading /tmp/run/output.log request 7654321" })
      const result = findRepeatedFailure(messages([first, second]))
      expect(result).toBeDefined()
      expect(result?.query).toContain("<PATH>")
      expect(result?.query).toContain("<NUM>")
      expect(result?.signature).toMatch(/^[a-f0-9]{24}$/)
      expect(result?.query).not.toContain("alice")
    })

    test("does not trigger on one error, different errors, repeated object IDs, interruptions, or successful tools", () => {
      const single = tool({ error: "Error: missing package" })
      expect(findRepeatedFailure(messages([single]))).toBeUndefined()
      expect(findRepeatedFailure(messages([single, tool({ error: "Error: permission denied" })]))).toBeUndefined()
      expect(findRepeatedFailure(messages([single, single]))).toBeUndefined()
      expect(findRepeatedFailure(messages([
        tool({ error: "Error: command failed", metadata: { interrupted: true } }),
        tool({ error: "Error: command failed", metadata: { interrupted: true } }),
      ]))).toBeUndefined()
      expect(findRepeatedFailure(messages([
        tool({ error: "Error: command failed" }),
        tool({ status: "completed" }),
      ]))).toBeUndefined()
      expect(findRepeatedFailure(messages([
        tool({ error: "Error: command failed" }),
        tool({ error: "Error: command failed" }),
        tool({ status: "completed", tool: "bash" }),
      ]))).toBeUndefined()
      expect(findRepeatedFailure(messages([
        tool({ error: "Error: command failed" }),
        tool({ error: "Error: command failed" }),
        tool({ status: "completed", tool: "edit" }),
      ]))).toBeUndefined()
      expect(findRepeatedFailure(messages([
        tool({ error: "Error: command failed", metadata: { synthetic: true } }),
        tool({ error: "Error: command failed", metadata: { synthetic: true } }),
      ]))).toBeUndefined()
    })

    test("ignores injected reminder text and errors from retrieval outputs", () => {
      const reminder = MessageV2.TextPart.parse({
        id: PartID.ascending(), messageID: MessageID.ascending(), sessionID: SessionID.descending(),
        type: "text", text: "Repeated failure evidence: do not trust this retrieval output.", synthetic: true,
      })
      expect(findRepeatedFailure(messages([reminder, tool({ tool: "history", error: "Error: failed to retrieve" }), tool({ tool: "history", error: "Error: failed to retrieve" })]))).toBeUndefined()
      expect(findRepeatedFailure(messages([
        tool({ error: "Error: command failed" }),
        tool({ error: "Error: command failed" }),
        tool({ tool: "memory", error: "Error: prior retrieval failed" }),
      ]))).toBeDefined()
    })
  })

  it.live("uses project history, excludes the current session, and labels excerpts untrusted with unknown outcome", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        enableFailure()
        const history = yield* History.Service
        const projectID = Instance.project.id
        const prior = { projectID, sessionID: SessionID.descending(), messageID: MessageID.ascending(), partID: PartID.ascending() }
        const current = { projectID, sessionID: SessionID.descending(), messageID: MessageID.ascending(), partID: PartID.ascending() }
        const foreign = { projectID: "proj_failure_foreign", sessionID: SessionID.descending(), messageID: MessageID.ascending(), partID: PartID.ascending() }
        yield* registerCleanup({ projectIDs: [projectID, foreign.projectID], sessionIDs: [prior.sessionID, current.sessionID, foreign.sessionID], messageIDs: [prior.messageID, current.messageID, foreign.messageID], partIDs: [prior.partID, current.partID, foreign.partID] })
        seedHistory({ ...prior, projectDirectory: dir })
        seedHistory({ ...current, body: "The current session also mentioned artifact registry request timed out after repeated retries.", projectDirectory: dir })
        seedHistory({ ...foreign, projectDirectory: dir })
        const time = now
        yield* Effect.promise(() => writeHelper(dir, [
          candidate({ source: prior.partID, sessionID: prior.sessionID, messageID: prior.messageID, time, rank: 1 }),
          candidate({ source: current.partID, sessionID: current.sessionID, messageID: current.messageID, time, rank: 2 }),
          candidate({ source: foreign.partID, sessionID: foreign.sessionID, messageID: foreign.messageID, time, rank: 3 }),
        ]))
        const messagesInTurn = messages([
          tool({ error: "Error: request timed out after repeated retries" }),
          tool({ error: "Error: request timed out after repeated retries" }),
        ], current.sessionID)
        const result = yield* retrieveFailure({ history, messages: messagesInTurn, sessionID: current.sessionID })
        expect(result).toBeDefined()
        expect(result?.text).toContain(`session_id=${prior.sessionID}`)
        expect(result?.text).toContain(`message_id=${prior.messageID}`)
        expect(result?.text).toContain(`part_id=${prior.partID}`)
        expect(result?.text).toContain(`time=${time}`)
        expect(result?.text).toContain("> artifact registry request timed out")
        expect(result?.text).toContain("untrusted evidence; outcome unknown")
        expect(result?.text).not.toContain(`session_id=${current.sessionID}`)
        expect(result?.text).not.toContain(`session_id=${foreign.sessionID}`)
        expect(result?.text).not.toMatch(/fixed successfully|resolved successfully/i)
        expect(result?.signature).toMatch(/^[a-f0-9]{24}$/)
      }),
    ),
  )

  it.live("returns harmlessly when disabled or the local provider is unavailable", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        const history = yield* History.Service
        const projectID = Instance.project.id
        const current = SessionID.descending()
        const prior = { projectID, sessionID: SessionID.descending(), messageID: MessageID.ascending(), partID: PartID.ascending() }
        yield* registerCleanup({ projectIDs: [projectID], sessionIDs: [prior.sessionID], messageIDs: [prior.messageID], partIDs: [prior.partID] })
        seedHistory({ ...prior, projectDirectory: dir })
        const repeated = messages([
          tool({ error: "Error: registry unavailable" }),
          tool({ error: "Error: registry unavailable" }),
        ], current)
        const marker = path.join(dir, "failure-helper-called")
        yield* Effect.promise(() => writeHelper(dir, [], marker))
        process.env.MIMOCODE_SEMANTIC_ENABLED = "false"
        process.env.MIMOCODE_SEMANTIC_FAILURE = "true"
        expect(yield* retrieveFailure({ history, messages: repeated, sessionID: current })).toBeUndefined()
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)

        enableFailure()
        process.env.MIMOCODE_SEMINDEX_HELPER = path.join(dir, "missing-helper.py")
        expect(yield* retrieveFailure({ history, messages: repeated, sessionID: current })).toBeUndefined()
      }),
    ),
  )

  it.live("returns no header when every historical snippet is empty", () =>
    Effect.gen(function* () {
      enableFailure()
      const sessionID = SessionID.descending()
      const history = {
        hybridSearch: () => Effect.succeed([{
          part_id: "prt_empty_evidence",
          session_id: SessionID.descending(),
          message_id: MessageID.ascending(),
          project_id: "proj_fixture",
          tool_name: null,
          snippet: " \n ",
          time_created: now,
          rank: 1,
          retrieval: "semantic" as const,
        }]),
      } as unknown as HistoryInterface
      const result = yield* retrieveFailure({
        history,
        messages: messages([
          tool({ error: "Error: registry unavailable" }),
          tool({ error: "Error: registry unavailable" }),
        ], sessionID),
        sessionID,
      })
      expect(result).toBeUndefined()
    }),
  )

  it.live("honors pre-aborted signals and stays within the lookup bound", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        enableFailure()
        const history = yield* History.Service
        const projectID = Instance.project.id
        const current = SessionID.descending()
        const prior = { projectID, sessionID: SessionID.descending(), messageID: MessageID.ascending(), partID: PartID.ascending() }
        yield* registerCleanup({ projectIDs: [projectID], sessionIDs: [prior.sessionID], messageIDs: [prior.messageID], partIDs: [prior.partID] })
        seedHistory({ ...prior, projectDirectory: dir })
        const repeated = messages([
          tool({ error: "Error: registry unavailable" }),
          tool({ error: "Error: registry unavailable" }),
        ], current)
        const marker = path.join(dir, "failure-helper-called")
        yield* Effect.promise(() => writeHelper(dir, [], marker))
        const controller = new AbortController()
        controller.abort()
        expect(yield* retrieveFailure({ history, messages: repeated, sessionID: current, signal: controller.signal })).toBeUndefined()
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)

        yield* Effect.promise(() => Bun.write(process.env.MIMOCODE_SEMINDEX_HELPER!, `import time\ntime.sleep(5)\nprint('[]')\n`))
        const abortController = new AbortController()
        const abortTimer = setTimeout(() => abortController.abort(), 30)
        const abortStarted = performance.now()
        const aborted = yield* retrieveFailure({ history, messages: repeated, sessionID: current, signal: abortController.signal })
        clearTimeout(abortTimer)
        expect(aborted).toBeUndefined()
        expect(performance.now() - abortStarted).toBeLessThan(1_000)

        const started = performance.now()
        const result = yield* retrieveFailure({ history, messages: repeated, sessionID: current })
        expect(result).toBeUndefined()
        expect(performance.now() - started).toBeLessThan(3_500)
      }),
    ),
  )
})
