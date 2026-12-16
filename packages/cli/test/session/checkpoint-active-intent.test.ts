import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { renderActiveIntentForTest } from "../../src/session/checkpoint"
import type { MessageV2 } from "../../src/session/message-v2"
import type { MessageID, SessionID } from "../../src/session/schema"

const SID = "s_active_intent" as SessionID

function userMsg(
  id: string,
  parts: Array<{ type: string; text?: string; synthetic?: boolean }>,
  extra?: { provenance?: unknown },
): MessageV2.WithParts {
  return {
    info: {
      id: id as MessageID,
      sessionID: SID,
      role: "user",
      time: { created: 0 },
      agent: "build",
      model: { providerID: "test", modelID: "test-model" },
      ...(extra?.provenance ? { provenance: extra.provenance } : {}),
    },
    parts: parts.map((p, i) => ({
      id: `${id}_p${i}`,
      sessionID: SID,
      messageID: id,
      ...p,
    })),
  } as unknown as MessageV2.WithParts
}

describe("renderActiveIntent", () => {
  test("skips provenance and synthetic user messages, quoting the real user turn", async () => {
    const msgs = [
      userMsg("m_real", [{ type: "text", text: "please implement the thing" }]),
      userMsg("m_hook", [{ type: "text", text: "hook injected task" }], {
        provenance: { hookPhase: "pre", hookIteration: 0, pluginNames: ["p"], hookIDs: ["h"] },
      }),
      userMsg("m_synth", [{ type: "text", text: "<system-reminder>synthetic</system-reminder>", synthetic: true }]),
    ]

    const text = await Effect.runPromise(renderActiveIntentForTest(SID, msgs, msgs.length - 1))

    expect(text).toContain("ACTIVE_INTENT_MESSAGE_ID = m_real")
    expect(text).toContain("please implement the thing")
    expect(text).not.toContain("hook injected task")
    expect(text).not.toContain("synthetic</system-reminder>")
  })

  test("wording defers to Rule 1.5: quote verbatim only for the commitment-style active intent", async () => {
    const msgs = [userMsg("m1", [{ type: "text", text: "what is the count?" }])]
    const text = await Effect.runPromise(renderActiveIntentForTest(SID, msgs, 0))
    expect(text).toMatch(/Per §1 Rule 1\.5/)
    expect(text).toMatch(/commitment-style active intent/)
    expect(text).toMatch(/inspection-style/)
  })

  test("returns the none-found marker when no real user message exists", async () => {
    const msgs = [userMsg("m_synth", [{ type: "text", text: "synthetic", synthetic: true }])]
    const text = await Effect.runPromise(renderActiveIntentForTest(SID, msgs, 0))
    expect(text).toContain("(none found above the watermark")
  })
})
