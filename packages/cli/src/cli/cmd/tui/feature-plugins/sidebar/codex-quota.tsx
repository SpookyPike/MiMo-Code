import type { TuiPlugin, TuiPluginApi, TuiPluginModule } from "@mimo-ai/plugin/tui"
import { For, Show, createSignal, onCleanup, onMount } from "solid-js"

/**
 * Codex subscription quota, read from the local codex-proxy's Prometheus gauges.
 *
 * The proxy reports what the Codex CLI's own `/status` shows — the share of each
 * window already used, and when it resets — as
 * `codexproxy_account_quota_used_percent{window="5h"|"7d"}` plus the matching
 * `_reset_timestamp_seconds`. Nothing is scraped when the proxy is not running:
 * the block simply does not render, because a stopped container is not an error.
 */

const id = "internal:sidebar-codex-quota"
const REFRESH_MS = 60_000
const METRICS_URL = process.env.MIMOCODE_CODEX_QUOTA_URL ?? "http://127.0.0.1:9090/metrics"

export type QuotaWindow = {
  window: string
  usedPercent?: number
  resetsAt?: number
}

const WINDOW_ORDER = ["5h", "7d"]

/** Parse the two quota gauges out of a Prometheus exposition body. */
export function parseQuotaMetrics(text: string): QuotaWindow[] {
  const windows = new Map<string, QuotaWindow>()
  const row = (window: string) => {
    const existing = windows.get(window)
    if (existing) return existing
    const created: QuotaWindow = { window }
    windows.set(window, created)
    return created
  }
  for (const line of text.split("\n")) {
    if (!line.startsWith("codexproxy_account_quota_")) continue
    const match = line.match(/^codexproxy_account_quota_(used_percent|reset_timestamp_seconds)\{[^}]*window="([^"]+)"[^}]*\}\s+(\S+)\s*$/)
    if (!match) continue
    const [, metric, window, raw] = match
    const value = Number(raw)
    if (!Number.isFinite(value)) continue
    if (metric === "used_percent") row(window).usedPercent = value
    else row(window).resetsAt = value
  }
  return [...windows.values()]
    .filter((item) => item.usedPercent !== undefined || item.resetsAt !== undefined)
    .sort((a, b) => {
      const left = WINDOW_ORDER.indexOf(a.window)
      const right = WINDOW_ORDER.indexOf(b.window)
      return (left === -1 ? WINDOW_ORDER.length : left) - (right === -1 ? WINDOW_ORDER.length : right) ||
        a.window.localeCompare(b.window)
    })
}

/**
 * "13:28" when the reset falls on today, "27.11 13:28" when it falls later.
 * `at` is epoch **seconds**, the unit the Prometheus gauges carry; `now` defaults
 * to the same unit so a call site cannot pass `Date.now()` (milliseconds) by
 * accident — that mismatch read every reset as a different day.
 */
export function formatResets(at: number, now = Date.now() / 1000): string {
  const date = new Date(at * 1000)
  const hh = String(date.getHours()).padStart(2, "0")
  const mm = String(date.getMinutes()).padStart(2, "0")
  const sameDay = new Date(now * 1000).toDateString() === date.toDateString()
  if (sameDay) return `${hh}:${mm}`
  const dd = String(date.getDate()).padStart(2, "0")
  const mo = String(date.getMonth() + 1).padStart(2, "0")
  return `${dd}.${mo} ${hh}:${mm}`
}

export function CodexQuotaSidebar(props: { api: TuiPluginApi }) {
  const theme = () => props.api.theme.current
  const [rows, setRows] = createSignal<QuotaWindow[]>([])

  const load = async () => {
    try {
      const response = await fetch(METRICS_URL)
      if (!response.ok) return
      setRows(parseQuotaMetrics(await response.text()))
    } catch {
      // Proxy not running: keep the last reading and let the block hide itself.
    }
  }

  onMount(() => {
    void load()
    const handle = setInterval(() => void load(), REFRESH_MS)
    onCleanup(() => clearInterval(handle))
  })

  // The `box` must be the slot's unconditional first node. `Slot.renderEntry` drops a
  // plugin whose first frame has no output — and it never mounts the subtree it dropped,
  // so an outer `<Show>` on the empty reading kills `onMount`, the fetch, and the block
  // for the life of the process. Conditional content goes INSIDE the box.
  return (
    <box>
      <Show when={rows().length > 0}>
        <text fg={theme().text}>
          <b>Codex quota</b>
        </text>
        <For each={rows()}>
          {(row) => (
            <text fg={theme().textMuted}>
              {/* The gauge is quota USED; the Codex CLI's own /status shows what is LEFT,
                  so the block does the subtraction rather than inviting the comparison. */}
              <span style={{ fg: row.usedPercent !== undefined && row.usedPercent >= 90 ? theme().warning : theme().text }}>
                {row.window.padEnd(3)}
                {row.usedPercent === undefined ? "  ?" : ` ${Math.round(100 - row.usedPercent)}% left`}
              </span>
              {row.resetsAt === undefined ? "" : ` · resets ${formatResets(row.resetsAt)}`}
            </text>
          )}
        </For>
      </Show>
    </box>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    // Right after the context block, before the working directory.
    order: 110,
    slots: {
      sidebar_content() {
        return <CodexQuotaSidebar api={api} />
      },
    },
  })
}

const plugin: TuiPluginModule & { id: string } = {
  id,
  tui,
}

export default plugin