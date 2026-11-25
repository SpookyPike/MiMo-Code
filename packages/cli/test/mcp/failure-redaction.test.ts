import { describe, expect, test } from "bun:test"
import { startupFailureDetail } from "../../src/mcp"
import { ConfigMCP } from "../../src/config/mcp"

// Not token-shaped: a test using it proves the rule under test, not the
// sk-/hf_/ghp_ pattern sweep that would mask it anyway.
const plain = "opaquevalue-mcp-err"
const set = "<redacted: set>"

// The two credential surfaces `mcp list` prints, found by the artifact-level gate
// against real binaries: a local server's stderr quoted into the failure text, and
// a single-dash flag in a local server's argv.
describe("mcp list: local server failure text", () => {
  test("masks a credential pair in the child's stderr and keeps the diagnostic", () => {
    const detail = startupFailureDetail({
      message: "MCP error -32000: Connection closed",
      exitCode: 1,
      stderr: `provider said: failed {"api_key_value":"${plain}"}`,
    })
    expect(detail).toBe(
      `MCP error -32000: Connection closed; exit=1; provider said: failed {"api_key_value":"${set}"}`,
    )
    // A diagnostic stays readable: the parts that say what failed survive.
    expect(detail).toContain("MCP error -32000")
    expect(detail).toContain("Connection closed")
    expect(detail).toContain("exit=1")
    expect(detail).toContain("provider said:")
    expect(detail).not.toContain(plain)
  })

  test("masks the stderr with no exit code recorded", () => {
    expect(startupFailureDetail({ message: "spawn failed", stderr: `failed {"client_secret":"${plain}"}` })).toBe(
      `spawn failed; failed {"client_secret":"${set}"}`,
    )
  })

  test("keeps a clean failure verbatim, signal included", () => {
    expect(
      startupFailureDetail({
        message: "MCP error -32000: Connection closed",
        exitCode: 2,
        signalCode: "SIGTERM",
        stderr: "boom",
      }),
    ).toBe("MCP error -32000: Connection closed; exit=2; signal=SIGTERM; boom")
  })
})

describe("mcp list: local server command", () => {
  test("masks single-dash credential flags and the -k alias, separated and =", () => {
    expect(ConfigMCP.redactCommand(["server", "-k", plain])).toEqual(["server", "-k", "****"])
    expect(ConfigMCP.redactCommand(["server", `-k=${plain}`])).toEqual(["server", "-k=****"])
    expect(ConfigMCP.redactCommand(["server", "-api-key", plain])).toEqual(["server", "-api-key", "****"])
    expect(ConfigMCP.redactCommand(["server", "-apikey", plain])).toEqual(["server", "-apikey", "****"])
    expect(ConfigMCP.redactCommand(["server", "-token", plain])).toEqual(["server", "-token", "****"])
    expect(ConfigMCP.redactCommand(["server", "-secret", plain])).toEqual(["server", "-secret", "****"])
    expect(ConfigMCP.redactCommand(["server", "-password", plain])).toEqual(["server", "-password", "****"])
    expect(ConfigMCP.redactCommand(["server", "-credential", plain])).toEqual(["server", "-credential", "****"])
    expect(ConfigMCP.redactCommand(["server", `-api-key=${plain}`])).toEqual(["server", "-api-key=****"])
    expect(ConfigMCP.redactCommand(["server", "--api-key", plain])).toEqual(["server", "--api-key", "****"])
    expect(ConfigMCP.redactCommand(["server", `--api-key=${plain}`])).toEqual(["server", "--api-key=****"])
  })

  test("leaves a non-credential flag and its value alone", () => {
    expect(ConfigMCP.redactCommand(["server", "-p", "8080", "--port", "8080", "-v"])).toEqual([
      "server",
      "-p",
      "8080",
      "--port",
      "8080",
      "-v",
    ])
  })
})