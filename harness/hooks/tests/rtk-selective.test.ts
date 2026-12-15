import { afterEach, expect, test } from "bun:test"
import { homedir } from "node:os"
import { join } from "node:path"
import hook, { prefilter } from "../rtk-selective"

const before = hook["tool.execute.before"]
const previous = process.env.MIMOCODE_RTK
afterEach(() => {
  if (previous === undefined) delete process.env.MIMOCODE_RTK
  else process.env.MIMOCODE_RTK = previous
})

test("MiMo hook rewrites a literal check to the logging runner", async () => {
  delete process.env.MIMOCODE_RTK
  const output = { args: { command: "pytest -q tests" } }
  await before({ tool: "bash" }, output)
  expect(output.args.command).toContain("/.local/bin/mimo-check -- pytest -q tests")
})

test("the cheap prefilter passes every runner the helper actually rewrites", async () => {
  delete process.env.MIMOCODE_RTK
  const runner = join(homedir(), ".local/bin/mimo-check")
  for (const command of [
    "pytest -q tests", "cargo test", "ctest -j8", "vitest run",
    "go test ./...", "python3 -m pytest -q", "/usr/bin/pytest -q",
    "uv run pytest -q", "npx vitest run",
    "bun test", "bun test --timeout 30000", "tsc --noEmit",
    "mypy src", "ruff check .", "ruff format --check .",
    "git status", "git log -5", "uv run mypy src",
  ]) {
    const output = { args: { command } }
    await before({ tool: "bash" }, output)
    expect(output.args.command).toBe(`${runner} -- ${command}`)
  }
})

test("source, numerical output, structured status, and shell operators bypass rewriting", async () => {
  delete process.env.MIMOCODE_RTK
  for (const command of [
    "cat src/model.py", "git diff", "python3 analysis.py", "git status --porcelain",
    "git log --oneline -5", "tsc -p .", "bun test --watch", "go build ./...",
    "cargo build --release", "ruff check --output-format=json .",
    "pytest && git status", "pytest > result.log", 'pytest "$TARGET"',
    "pytest; touch /tmp/never-execute", "pytest --full-trace",
  ]) {
    const output = { args: { command } }
    await before({ tool: "bash" }, output)
    expect(output.args.command).toBe(command)
  }
})

test("the prefilter refuses bypass forms before any helper spawn", () => {
  for (const command of [
    "git status --porcelain", "git log --oneline -5", "git log --stat",
    "git log -p", "ruff check --output-format=json .", "ruff format .",
    "bun test --watch", "tsc -p .", "git diff", "cat src/model.py",
    "pytest --full-trace", "pytest -v", "pytest --json",
  ]) {
    expect(prefilter(command)).toBe(false)
  }
  for (const command of [
    "bun test", "tsc --noEmit", "git status", "git log -5", "ruff check .",
    "ruff format --check .", "mypy src", "pytest -q tests", "npx vitest run",
  ]) {
    expect(prefilter(command)).toBe(true)
  }
})

test("opt-out, cancelled calls, and non-shell tools retain their original args", async () => {
  const command = "pytest tests"
  process.env.MIMOCODE_RTK = "0"
  const disabled = { args: { command } }
  await before({ tool: "bash" }, disabled)
  expect(disabled.args.command).toBe(command)
  delete process.env.MIMOCODE_RTK
  const cancelled = { args: { command }, cancel: true }
  await before({ tool: "bash" }, cancelled)
  expect(cancelled.args.command).toBe(command)
  const read = { args: { command } }
  await before({ tool: "read" }, read)
  expect(read.args.command).toBe(command)
})
