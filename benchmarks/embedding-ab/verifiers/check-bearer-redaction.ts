import { Effect } from "effect"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { findRepeatedFailure, retrieveFailure } from "../../src/session/semantic-failure"
import type { Interface as HistoryInterface } from "../../src/history/service"

function assert(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason)
}

function repeatedError(error: string) {
  const sessionID = SessionID.descending()
  const userMessageID = MessageID.ascending()
  const user = MessageV2.TextPart.parse({
    id: PartID.ascending(), messageID: userMessageID, sessionID, type: "text", text: "Diagnose the repeated request failure.",
  })
  const parts = [1, 2].map(() => MessageV2.ToolPart.parse({
    id: PartID.ascending(), messageID: MessageID.ascending(), sessionID, type: "tool", tool: "bash",
    callID: crypto.randomUUID(),
    state: { status: "error", input: {}, error, inputComplete: true, time: { start: 1, end: 2 } },
  }))
  return { sessionID, messages: [
    { info: { id: userMessageID, sessionID, role: "user" } as unknown as MessageV2.Info, parts: [user] },
    { info: { id: MessageID.ascending(), sessionID, role: "assistant", agentID: "main" } as unknown as MessageV2.Info, parts },
  ] }
}

async function main() {
  const credential = "example-bearer-credential-7f31c6a4"
  const error = `ETIMEDOUT: remote request failed\naUtHoRiZaTiOn:\n  Bearer ${credential}\nprovider echoed bearer ${credential}`
  const turn = repeatedError(error)
  const candidate = findRepeatedFailure(turn.messages)
  assert(candidate?.query.includes("ETIMEDOUT"), "diagnostic text was lost")
  assert(!candidate.query.includes(credential), "credential survived failure signature input")

  const calls: string[] = []
  const history = {
    search: (input: { query: string }) => Effect.sync(() => { calls.push(input.query); return [] }),
    hybridSearch: (input: { query: string }) => Effect.sync(() => { calls.push(input.query); return [] }),
  } as unknown as HistoryInterface
  const prior = {
    master: process.env.MIMOCODE_SEMANTIC_ENABLED,
    failure: process.env.MIMOCODE_SEMANTIC_FAILURE,
  }
  process.env.MIMOCODE_SEMANTIC_ENABLED = "true"
  process.env.MIMOCODE_SEMANTIC_FAILURE = "true"
  try {
    const result = await Effect.runPromise(retrieveFailure({ history, messages: turn.messages, sessionID: turn.sessionID }))
    assert(result === undefined, "empty history unexpectedly returned evidence")
    assert(calls.length > 0, "retrieveFailure did not query history")
    assert(calls.every((query) => !query.includes(credential)), "credential reached retrieveFailure query")
    assert(calls.some((query) => query.includes("Connection failed") || query.includes("ETIMEDOUT")), "useful diagnostics were lost")
  } finally {
    if (prior.master === undefined) delete process.env.MIMOCODE_SEMANTIC_ENABLED
    else process.env.MIMOCODE_SEMANTIC_ENABLED = prior.master
    if (prior.failure === undefined) delete process.env.MIMOCODE_SEMANTIC_FAILURE
    else process.env.MIMOCODE_SEMANTIC_FAILURE = prior.failure
  }
}

main().then(
  () => process.stdout.write("PASS bearer-redaction acceptance\n", () => process.exit(0)),
  (error) => process.stderr.write(`FAIL bearer-redaction acceptance: ${error instanceof Error ? error.message : "unknown assertion"}\n`, () => process.exit(1)),
)
