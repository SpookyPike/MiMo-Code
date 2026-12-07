/**
 * `mimo run --command <name> <args…>` hands its positional arguments to a slash
 * command as `arguments`. Those are data, not prose: quoting them in `run` would
 * deliver literal quotes and break any command whose parser expects the raw
 * text. `/goal check=<id> -- <condition>` was silently degraded to a prose goal
 * that way — the named check executable never ran and the judge decided the
 * stop. The quoting stays for the free-text message path only.
 */

import { describe, expect, test } from "bun:test"
import { buildRunMessage } from "../../src/cli/cmd/run"

describe("run message building", () => {
  test("a command receives a space-containing argument unquoted", () => {
    const message = buildRunMessage({ message: ["check=probe-marker -- marker test"], command: "goal" })
    expect(message).toBe("check=probe-marker -- marker test")
    expect(message.startsWith('"')).toBe(false)
    expect(message.endsWith('"')).toBe(false)
  })

  test("command arguments join with a single space and stay raw", () => {
    expect(buildRunMessage({ message: ["a b"], passthrough: ["c d"], command: "goal" })).toBe("a b c d")
  })

  test("the free-text message path still quotes a space-containing argument", () => {
    expect(buildRunMessage({ message: ["hello world", "plain"] })).toBe('"hello world" plain')
  })

  test("the free-text message path still escapes inner quotes", () => {
    expect(buildRunMessage({ message: ['say "hi" now'] })).toBe('"say \\"hi\\" now"')
  })
})