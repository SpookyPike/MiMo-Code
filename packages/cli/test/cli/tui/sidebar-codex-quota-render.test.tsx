/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { createSlot, createSolidSlotRegistry, testRender, useRenderer } from "@opentui/solid"
import { CodexQuotaSidebar } from "../../../src/cli/cmd/tui/feature-plugins/sidebar/codex-quota"
import { createTuiPluginApi } from "../../fixture/tui-plugin"

const METRICS = `codexproxy_account_quota_reset_timestamp_seconds{account="data",window="5h"} 1795800537
codexproxy_account_quota_reset_timestamp_seconds{account="data",window="7d"} 1796244403
codexproxy_account_quota_used_percent{account="data",window="5h"} 28
codexproxy_account_quota_used_percent{account="data",window="7d"} 4
`

/**
 * Rendered through the real slot registry, not the bare component: `Slot.renderEntry`
 * drops a plugin whose first frame produces no node and never mounts the subtree it
 * dropped, so an empty first reading would silently kill the block for the life of the
 * process. A component-level test cannot see that.
 */
async function renderThroughSlot(fetchImpl: typeof fetch) {
  const api = createTuiPluginApi({})
  function Harness() {
    const renderer = useRenderer()
    const registry = createSolidSlotRegistry(renderer as never, {} as never)
    registry.register({
      id: "quota",
      order: 110,
      slots: { sidebar_content: () => <CodexQuotaSidebar api={api} /> },
    } as never)
    const Slot = createSlot(registry as never)
    return <Slot name="sidebar_content" />
  }
  const real = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    const app = await testRender(() => <Harness />)
    // The reading arrives in a promise: the first frame is the empty box.
    await app.renderOnce()
    await app.renderOnce()
    return app.captureCharFrame()
  } finally {
    globalThis.fetch = real
  }
}

test("the block survives an empty first frame and renders the fetched quota", async () => {
  const frame = await renderThroughSlot((async () => new Response(METRICS)) as unknown as typeof fetch)
  expect(frame).toContain("Codex quota")
  // The gauge is used (28 / 4); the block shows what is left, like the Codex CLI does.
  expect(frame).toContain("72% left")
  expect(frame).toContain("96% left")
  expect(frame).toContain("resets")
})

test("a failed read renders nothing rather than an error", async () => {
  const frame = await renderThroughSlot((async () => {
    throw new Error("ECONNREFUSED")
  }) as unknown as typeof fetch)
  expect(frame).not.toContain("Codex quota")
})