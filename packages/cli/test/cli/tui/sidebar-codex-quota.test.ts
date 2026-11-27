import { describe, expect, test } from "bun:test"
import { formatResets, parseQuotaMetrics } from "../../../src/cli/cmd/tui/feature-plugins/sidebar/codex-quota"

// Verbatim excerpt of what the codex-proxy exposes on 127.0.0.1:9090/metrics.
const METRICS = `# HELP codexproxy_account_quota_observed_timestamp_seconds Unix time of the account's last quota report
# TYPE codexproxy_account_quota_observed_timestamp_seconds gauge
codexproxy_account_quota_observed_timestamp_seconds{account="data"} 1795783599
# HELP codexproxy_account_quota_reset_timestamp_seconds Unix time the account's quota window resets
# TYPE codexproxy_account_quota_reset_timestamp_seconds gauge
codexproxy_account_quota_reset_timestamp_seconds{account="data",window="5h"} 1795800537
codexproxy_account_quota_reset_timestamp_seconds{account="data",window="7d"} 1796244403
# HELP codexproxy_account_quota_used_percent Share of the account's subscription quota window used
# TYPE codexproxy_account_quota_used_percent gauge
codexproxy_account_quota_used_percent{account="data",window="5h"} 28
codexproxy_account_quota_used_percent{account="data",window="7d"} 4
# unrelated gauges must not leak in
codexproxy_requests_total{status="ok"} 12
`

describe("sidebar codex quota", () => {
  test("reads both windows with their reset times, in a stable order", () => {
    expect(parseQuotaMetrics(METRICS)).toEqual([
      { window: "5h", usedPercent: 28, resetsAt: 1795800537 },
      { window: "7d", usedPercent: 4, resetsAt: 1796244403 },
    ])
  })

  test("a window that only reports a reset still renders", () => {
    const rows = parseQuotaMetrics(
      'codexproxy_account_quota_reset_timestamp_seconds{account="data",window="7d"} 1796244403\n',
    )
    expect(rows).toEqual([{ window: "7d", resetsAt: 1796244403 }])
  })

  test("no metrics means no block, not a zero", () => {
    expect(parseQuotaMetrics("")).toEqual([])
    expect(parseQuotaMetrics("# only comments\n")).toEqual([])
  })

  test("a reset today prints the clock, a later one prints the date too", () => {
    // Seconds, like the gauges and the component's own clock: passing
    // milliseconds here hid a day comparison that read `now` as ms.
    const noon = new Date(2026, 10, 27, 12, 0, 0).getTime() / 1000
    const laterToday = new Date(2026, 10, 27, 13, 28, 0).getTime() / 1000
    const nextWeek = new Date(2026, 11, 4, 13, 28, 0).getTime() / 1000
    expect(formatResets(laterToday, noon)).toBe("13:28")
    expect(formatResets(nextWeek, noon)).toBe("04.12 13:28")
  })

  test("the default clock is seconds, not milliseconds", () => {
    // A component that passes `Date.now()` reads every reset as another day.
    const now = Date.now() / 1000
    const inAnHour = now + 3600
    expect(formatResets(inAnHour)).toBe(formatResets(inAnHour, now))
  })
})