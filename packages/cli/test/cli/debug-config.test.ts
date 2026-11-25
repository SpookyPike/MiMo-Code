import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test("debug config prints credential presence and preserves model settings", async () => {
  const secret = "sk-test-debug-config"
  await using tmp = await tmpdir({
    config: {
      model: "test/example-tokenizer",
      provider: { test: { options: { apiKey: secret, maxTokens: 4096 } } },
    },
  })
  const child = Bun.spawn([process.execPath, "run", "--conditions=browser", "src/index.ts", "debug", "config"], {
    cwd: path.resolve(import.meta.dir, "../.."),
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      MIMOCODE_TEST_MANAGED_CONFIG_DIR: process.env.MIMOCODE_TEST_MANAGED_CONFIG_DIR,
      MIMOCODE_DB: ":memory:",
      MIMOCODE_CONFIG: path.join(tmp.path, "mimocode.json"),
      MIMOCODE_DISABLE_PROJECT_CONFIG: "true",
      MIMOCODE_DISABLE_DEFAULT_PLUGINS: "true",
      MIMOCODE_DISABLE_MODELS_FETCH: "true",
      MIMOCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "true",
    },
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(25_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(code, stderr).toBe(0)
  expect(stdout).not.toContain(secret)
  expect(JSON.parse(stdout)).toMatchObject({
    model: "test/example-tokenizer",
    provider: { test: { options: { apiKey: "<redacted: set>", maxTokens: 4096 } } },
  })
}, 30_000)
