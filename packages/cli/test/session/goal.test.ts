/**
 * Unit tests for the per-session goal stop-condition service (session/goal.ts).
 *
 * Covers the state machine (set / get / clear / bumpReact) — the deterministic
 * logic that drives the main runLoop's goal gate — and the deterministic check
 * runner (`/goal check=<id>`), which is exercised with real executables so the
 * exit-status contract is never simulated. The judge model call
 * (Goal.evaluate) is exercised by the integration path in prompt.ts and the live
 * headless harness; it converts the conversation to native model messages (tool
 * calls/results/images preserved) rather than flattening to text.
 */

import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { tmpdir } from "../fixture/fixture"
import { Global } from "../../src/global"
import { Instance } from "../../src/project/instance"
import { Goal } from "../../src/session/goal"
import { SessionID } from "../../src/session/schema"
import { Log } from "../../src/util"

void Log.init({ print: false })

afterEach(async () => {
  await Instance.disposeAll()
})

const ses = SessionID.make("ses_goal_test")

/** Checks run from the user's config dir; only their real exit status matters. */
const checkDir = path.join(Global.Path.config, "goal-checks")

/** Install a real executable check; the returned scope removes it again. */
async function installCheck(body: string) {
  await fs.mkdir(checkDir, { recursive: true })
  const name = `goal-test-${Math.random().toString(36).slice(2)}`
  const file = path.join(checkDir, name)
  await fs.writeFile(file, body)
  await fs.chmod(file, 0o755)
  return {
    name,
    [Symbol.asyncDispose]: () => fs.rm(file, { force: true }),
  }
}

function runGoal<A>(dir: string, fn: (goal: Goal.Interface) => Effect.Effect<A>) {
  return Instance.provide({
    directory: dir,
    fn: () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const goal = yield* Goal.Service
          return yield* fn(goal)
        }).pipe(Effect.scoped, Effect.provide(Goal.defaultLayer)),
      ),
  })
}

describe("Goal state machine", () => {
  test("set then get returns the condition with react=0", async () => {
    await using tmp = await tmpdir({})
    const got = await runGoal(tmp.path, (goal) =>
      Effect.gen(function* () {
        yield* goal.set(ses, "tests pass")
        return yield* goal.get(ses)
      }),
    )
    expect(got?.condition).toBe("tests pass")
    expect(got?.react).toBe(0)
  })

  test("get with no goal returns undefined", async () => {
    await using tmp = await tmpdir({})
    const got = await runGoal(tmp.path, (goal) => goal.get(ses))
    expect(got).toBeUndefined()
  })

  test("clear removes the goal", async () => {
    await using tmp = await tmpdir({})
    const got = await runGoal(tmp.path, (goal) =>
      Effect.gen(function* () {
        yield* goal.set(ses, "build green")
        yield* goal.clear(ses)
        return yield* goal.get(ses)
      }),
    )
    expect(got).toBeUndefined()
  })

  test("bumpReact increments and is reflected in get", async () => {
    await using tmp = await tmpdir({})
    const result = await runGoal(tmp.path, (goal) =>
      Effect.gen(function* () {
        yield* goal.set(ses, "x")
        const first = yield* goal.bumpReact(ses)
        const second = yield* goal.bumpReact(ses)
        const current = yield* goal.get(ses)
        return { first, second, current: current?.react }
      }),
    )
    expect(result.first).toBe(1)
    expect(result.second).toBe(2)
    expect(result.current).toBe(2)
  })

  test("bumpReact with no active goal returns 0", async () => {
    await using tmp = await tmpdir({})
    const n = await runGoal(tmp.path, (goal) => goal.bumpReact(ses))
    expect(n).toBe(0)
  })

  test("set resets react back to 0", async () => {
    await using tmp = await tmpdir({})
    const got = await runGoal(tmp.path, (goal) =>
      Effect.gen(function* () {
        yield* goal.set(ses, "a")
        yield* goal.bumpReact(ses)
        yield* goal.set(ses, "b")
        return yield* goal.get(ses)
      }),
    )
    expect(got?.condition).toBe("b")
    expect(got?.react).toBe(0)
  })

  test("set stores the check id, and a prose goal has none", async () => {
    await using tmp = await tmpdir({})
    const got = await runGoal(tmp.path, (goal) =>
      Effect.gen(function* () {
        yield* goal.set(ses, "the fixture verifier passes", "example")
        const checked = yield* goal.get(ses)
        yield* goal.set(ses, "tests pass")
        const prose = yield* goal.get(ses)
        return { checked: checked?.check, prose: prose?.check }
      }),
    )
    expect(got.checked).toBe("example")
    expect(got.prose).toBeUndefined()
  })
})

// The check runner spawns the executable directly (never through a shell), so
// these need a real POSIX child process.
const unix = process.platform !== "win32" ? test : test.skip

describe("Goal deterministic check", () => {
  unix("exit 0 is a pass, run from the session directory", async () => {
    await using tmp = await tmpdir({})
    await using check = await installCheck("#!/bin/sh\ntouch .check-ran\nexit 0\n")
    const result = await runGoal(tmp.path, (goal) => goal.check({ id: check.name, cwd: tmp.path }))
    expect(result.result).toBe("pass")
    expect(result.evidence).toContain("check exited 0")
    expect(await Bun.file(path.join(tmp.path, ".check-ran")).exists()).toBe(true)
  })

  unix("exit 1 is unmet and keeps the check output as evidence", async () => {
    await using tmp = await tmpdir({})
    await using check = await installCheck('#!/bin/sh\necho "2 tests failed" >&2\nexit 1\n')
    const result = await runGoal(tmp.path, (goal) => goal.check({ id: check.name, cwd: tmp.path }))
    expect(result.result).toBe("unmet")
    expect(result.evidence).toContain("check exited 1")
    expect(result.evidence).toContain("2 tests failed")
  })

  unix("any other exit status is a verification error", async () => {
    await using tmp = await tmpdir({})
    await using check = await installCheck("#!/bin/sh\nexit 3\n")
    const result = await runGoal(tmp.path, (goal) => goal.check({ id: check.name, cwd: tmp.path }))
    expect(result.result).toBe("error")
    expect(result.evidence).toContain("check exited 3")
  })

  unix("a check that outlives its deadline is a verification error", async () => {
    await using tmp = await tmpdir({})
    await using check = await installCheck("#!/bin/sh\nexec sleep 30\n")
    const result = await runGoal(tmp.path, (goal) => goal.check({ id: check.name, cwd: tmp.path, timeoutMs: 100 }))
    expect(result.result).toBe("error")
    expect(result.evidence).toContain("timed out after 100ms")
  })

  unix("a missing executable is a verification error", async () => {
    await using tmp = await tmpdir({})
    const result = await runGoal(tmp.path, (goal) => goal.check({ id: "goal-test-does-not-exist", cwd: tmp.path }))
    expect(result.result).toBe("error")
    expect(result.evidence).toContain("check not found")
  })

  unix("an id that is not a bare file name never reaches a path", async () => {
    await using tmp = await tmpdir({})
    const result = await runGoal(tmp.path, (goal) => goal.check({ id: "../escape", cwd: tmp.path }))
    expect(result.result).toBe("error")
    expect(result.evidence).toContain("invalid check id")
  })

  unix("evidence from a chatty check stays bounded", async () => {
    await using tmp = await tmpdir({})
    await using check = await installCheck("#!/bin/sh\nyes | head -c 5000\nexit 1\n")
    const result = await runGoal(tmp.path, (goal) => goal.check({ id: check.name, cwd: tmp.path }))
    expect(result.result).toBe("unmet")
    expect(result.evidence.length).toBeLessThan(2_100)
  })

  // The drain grace belongs to the pipes, not to the check's runtime: a check
  // slower than the grace must still hand its diagnostics to the operator.
  unix("a check slower than the drain grace keeps its diagnostics", async () => {
    await using tmp = await tmpdir({})
    await using check = await installCheck('#!/bin/sh\nsleep 3\necho "3 tests failed" >&2\nexit 1\n')
    const result = await runGoal(tmp.path, (goal) => goal.check({ id: check.name, cwd: tmp.path }))
    expect(result.result).toBe("unmet")
    expect(result.evidence).toContain("check exited 1")
    expect(result.evidence).toContain("3 tests failed")
  })

  // The deadline governs the process, not the pipes: a check that exits just
  // before it, while a grandchild keeps the pipe open, has a real verdict.
  unix("an exit before the deadline is not turned into a timeout by the pipe grace", async () => {
    await using tmp = await tmpdir({})
    await using check = await installCheck(
      '#!/bin/sh\nsleep 4 &\necho "grandchild holds the pipe" >&2\nexit 1\n',
    )
    const result = await runGoal(tmp.path, (goal) => goal.check({ id: check.name, cwd: tmp.path, timeoutMs: 500 }))
    expect(result.result).toBe("unmet")
    expect(result.evidence).toContain("check exited 1")
    expect(result.evidence).toContain("grandchild holds the pipe")
  })
})
