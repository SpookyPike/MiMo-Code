import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { buildFileManifest, buildSummaryMessage, buildTail, overflowVerdict, shrinkLargeToolResults } from "../../src/session/compaction"
import { Token } from "../../src/util"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { ProviderTest } from "../fake/provider"

const sessionID = SessionID.make("ses_test")

function user(id: string, text: string): MessageV2.WithParts {
  return {
    info: {
      id: MessageID.make(id),
      sessionID,
      role: "user",
      time: { created: 1 },
      agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
    },
    parts: [
      {
        id: PartID.ascending(),
        sessionID,
        messageID: MessageID.make(id),
        type: "text",
        text,
      },
    ],
  }
}

function assistant(id: string, parentID: string, parts: MessageV2.Part[]): MessageV2.WithParts {
  return {
    info: {
      id: MessageID.make(id),
      sessionID,
      role: "assistant",
      parentID: MessageID.make(parentID),
      time: { created: 2 },
      modelID: ModelID.make("test"),
      providerID: ProviderID.make("test"),
      mode: "build",
      agent: "build",
      path: { cwd: "/repo", root: "/repo" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts,
  }
}

function tool(id: string, tool: string, input: Record<string, unknown>, output: string, metadata = {}) {
  return {
    id: PartID.ascending(),
    sessionID,
    messageID: MessageID.make(id),
    type: "tool",
    tool,
    callID: `call-${id}`,
    state: {
      status: "completed",
      input,
      output,
      title: tool,
      metadata,
      time: { start: 1, end: 2 },
    },
  } satisfies MessageV2.ToolPart
}

describe("compaction projection", () => {
  test("file manifest describes read ranges and write intent without file contents", () => {
    const messages = [
      assistant("msg_read", "msg_parent", [
        tool(
          "msg_read",
          "read",
          { file_path: "/repo/src/auth/token.ts", offset: 120, limit: 141 },
          "120: secret-content\n260: final-line\n\n(Showing lines 120-260 of 500)",
          { truncated: true },
        ),
      ]),
      assistant("msg_edit", "msg_parent", [
        tool("msg_edit", "edit", { file_path: "/repo/src/auth/token.ts", old_string: "a", new_string: "b" }, "ok"),
      ]),
      assistant("msg_write", "msg_parent", [
        tool("msg_write", "write", { file_path: "/repo/tests/auth.test.ts" }, "ok", { exists: false }),
        {
          id: PartID.ascending(),
          sessionID,
          messageID: MessageID.make("msg_write"),
          type: "patch",
          hash: "hash",
          files: ["/repo/tests/auth.test.ts"],
        },
      ]),
    ]

    const manifest = buildFileManifest(messages, { worktree: "/repo" })!
    expect(manifest).toContain("## Attachments")
    expect(manifest).toContain("<files-touched>")
    expect(manifest).toContain("src/auth/token.ts (read: lines 120-260, then edited)")
    expect(manifest).toContain("tests/auth.test.ts (written)")
    expect(manifest).not.toContain("tests/auth.test.ts (written, then edited)")
    expect(manifest).toContain("re-read any file you need before editing it")
    expect(manifest).not.toContain("secret-content")
  })

  test("tail keeps newest whole rounds and never cuts a round in half", async () => {
    const oldUser = user("msg_old_user", "x".repeat(4_000))
    const oldAssistant = assistant("msg_old_assistant", "msg_old_user", [])
    const newUser = user("msg_new_user", "new")
    const newAssistant = assistant("msg_new_assistant", "msg_new_user", [])
    const text = newUser.parts.find((part): part is MessageV2.TextPart => part.type === "text")!
    text.metadata = { internal_only: "x".repeat(4_000) }
    const tail = await Effect.runPromise(
      buildTail({
        messages: [oldUser, oldAssistant, newUser, newAssistant],
        model: ProviderTest.model(),
        budget: 300,
      }),
    )

    expect(tail.map((message) => message.info.id)).toEqual([newUser.info.id, newAssistant.info.id])
    expect(JSON.stringify([newUser, newAssistant]).length).toBeGreaterThan(4_000)
  })

  test("large tool results become metadata-rich placeholders", () => {
    const message = assistant("msg_tool", "msg_parent", [
      tool("msg_tool", "read", { file_path: "/tmp/example/large.log" }, " x".repeat(10_000)),
    ])
    const shrunk = shrinkLargeToolResults([message])[0].parts[0]
    expect(shrunk.type).toBe("tool")
    if (shrunk.type !== "tool" || shrunk.state.status !== "completed") return
    expect(shrunk.state.output).toContain("Tool result omitted during compaction: 10000 tokens")
    expect(shrunk.state.output).toContain('Re-run "read"')
    expect(shrunk.state.metadata.compaction_tail_shrunk_tokens).toBe(10_000)
  })

  test("summary wrapper records trigger, history retrieval guidance, and tail presence without an unreadable transcript path", () => {
    const message = buildSummaryMessage("## Goal\nShip it", "provider-overflow", true)
    expect(message).toContain('trigger="provider-overflow"')
    expect(message).toContain("`history` tool")
    expect(message).toContain("Complete API rounds")
    expect(message).toContain("## Goal")
    expect(message).not.toContain("transcript-path")
    expect(message).not.toContain("mimocode.db")
  })
})

test("tail budgets native Responses images using the parent adapter", async () => {
  const model = ProviderTest.model()
  model.capabilities.input.image = true
  const part = tool("msg_image", "screenshot", {}, "Screenshot")
  const messages = [
    user("msg_user", "inspect"),
    assistant("msg_image", "msg_user", [
      {
        ...part,
        state: {
          ...part.state,
          attachments: [
            {
              id: PartID.ascending(),
              sessionID,
              messageID: MessageID.make("msg_image"),
              type: "file",
              mime: "image/png",
              url: "data:image/png;base64,AQID",
            },
          ],
        },
      },
    ]),
  ]
  const native = await MessageV2.toModelMessages(messages, model, { languageProvider: "openai.responses" })
  const fallback = await MessageV2.toModelMessages(messages, model)
  const budget = Token.estimate(JSON.stringify(native))
  expect(Token.estimate(JSON.stringify(fallback))).toBeGreaterThan(budget)
  expect(await Effect.runPromise(buildTail({ messages, model, budget, languageProvider: "openai.responses" }))).toEqual(
    messages,
  )
  expect(await Effect.runPromise(buildTail({ messages, model, budget, languageProvider: "openai.chat" }))).toEqual([])
})

// ---------------------------------------------------------------------------
// Plan §1a — no-progress overflow guard
// ---------------------------------------------------------------------------

const MODEL_REF = `${ProviderID.make("test")}/${ModelID.make("test")}`

function boundary(
  id: string,
  projection: { summary: string; tailStart?: string; tailEnd?: string },
): MessageV2.WithParts {
  return {
    info: {
      id: MessageID.make(id),
      sessionID,
      role: "user",
      time: { created: 1 },
      agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
    },
    parts: [
      {
        id: PartID.ascending(),
        sessionID,
        messageID: MessageID.make(id),
        type: "compaction",
        auto: true,
        overflow: true,
        projection: {
          version: 1,
          summary_message_id: MessageID.make(projection.summary),
          summary: "<conversation-summary>earlier turns</conversation-summary>",
          trigger: "provider-overflow",
          ...(projection.tailStart ? { tail_start_id: MessageID.make(projection.tailStart) } : {}),
          ...(projection.tailEnd ? { tail_end_id: MessageID.make(projection.tailEnd) } : {}),
        },
      },
    ],
  }
}

/** A completed assistant step that admitted `input` tokens. */
function step(id: string, parentID: string, input: number, summary = false): MessageV2.WithParts {
  return {
    info: {
      id: MessageID.make(id),
      sessionID,
      role: "assistant",
      parentID: MessageID.make(parentID),
      time: { created: 2 },
      modelID: ModelID.make("test"),
      providerID: ProviderID.make("test"),
      mode: "build",
      agent: "build",
      summary: summary ? true : undefined,
      path: { cwd: "/tmp/example", root: "/tmp/example" },
      cost: 0,
      tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [],
  }
}

const USABLE = 100_000

/** Token record as the provider normalizes it: `total` absent, parts summed. */
function usage(input: number): MessageV2.Assistant["tokens"] {
  return { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
}

describe("no-progress overflow guard", () => {
  test("no stored projection means there is nothing to compare — compaction proceeds", () => {
    const verdict = overflowVerdict({
      messages: [user("msg_u1", "work"), step("msg_a1", "msg_u1", 500_000)],
      model: MODEL_REF,
      usable: USABLE,
    })
    expect(verdict).toEqual({ state: "progress", reason: "no-projection" })
  })

  test("an identical projection with no headroom is terminal, and stays terminal when re-derived", () => {
    // The loop the probe measured: compaction ran, the very first request after
    // it was already over the trigger, and nothing shrank since.
    const messages = [
      user("msg_u1", "work"),
      step("msg_a1", "msg_u1", 500_000),
      boundary("msg_b1", { summary: "msg_s1", tailStart: "msg_t1", tailEnd: "msg_t2" }),
      step("msg_s1", "msg_b1", 0, true),
      step("msg_a2", "msg_b1", 480_000),
    ]
    const first = overflowVerdict({ messages, model: MODEL_REF, usable: USABLE, tokens: usage(480_000) })
    expect(first.state).toBe("no-progress")
    if (first.state !== "no-progress") return
    expect(first.reason).toBe("no-headroom")
    expect(first.projection).toEqual({
      summary_message_id: "msg_s1",
      tail_start_id: "msg_t1",
      tail_end_id: "msg_t2",
    })
    expect(first.postCompactionTokens).toBeGreaterThan(USABLE)

    // Restart mid-loop: the verdict is derived from the stored part, so a fresh
    // call over the same rows reaches the same terminal answer.
    const again = overflowVerdict({ messages: [...messages], model: MODEL_REF, usable: USABLE })
    expect(again.state).toBe("no-progress")
  })

  test("genuine growth after a compaction that DID make headroom keeps compacting", () => {
    const messages = [
      user("msg_u1", "work"),
      boundary("msg_b1", { summary: "msg_s1" }),
      step("msg_s1", "msg_b1", 0, true),
      // First request after the compaction fit under the trigger.
      step("msg_a2", "msg_b1", 40_000),
      step("msg_a3", "msg_b1", 500_000),
    ]
    expect(overflowVerdict({ messages, model: MODEL_REF, usable: USABLE, tokens: usage(500_000) })).toEqual({
      state: "progress",
      reason: "headroom",
    })
  })

  test("admitted input that went down is progress even when the compaction left no headroom", () => {
    const messages = [
      user("msg_u1", "work"),
      boundary("msg_b1", { summary: "msg_s1" }),
      step("msg_s1", "msg_b1", 0, true),
      step("msg_a2", "msg_b1", 480_000),
      step("msg_a3", "msg_b1", 460_000),
    ]
    expect(
      overflowVerdict({ messages, model: MODEL_REF, usable: USABLE, tokens: usage(460_000) }),
    ).toEqual({ state: "progress", reason: "input-reduced" })
  })

  test("a provider-rejected request that reports no usage still counts as no progress", () => {
    const messages = [
      boundary("msg_b1", { summary: "msg_s1" }),
      step("msg_s1", "msg_b1", 0, true),
      step("msg_a2", "msg_b1", 480_000),
    ]
    // The assistant row keeps its zeroed token record when the request is
    // rejected, so "unknown" must not read as "the input went down".
    expect(overflowVerdict({ messages, model: MODEL_REF, usable: USABLE, tokens: usage(0) }).state).toBe("no-progress")
  })

  test("new genuine user material and a model change both reset the guard", () => {
    const base = [
      boundary("msg_b1", { summary: "msg_s1" }),
      step("msg_s1", "msg_b1", 0, true),
      step("msg_a2", "msg_b1", 480_000),
    ]
    expect(overflowVerdict({ messages: [...base, user("msg_u2", "new instruction")], model: MODEL_REF, usable: USABLE })).toEqual({
      state: "progress",
      reason: "new-user-input",
    })
    expect(overflowVerdict({ messages: base, model: `other/model`, usable: USABLE })).toEqual({
      state: "progress",
      reason: "model-changed",
    })
  })
})
