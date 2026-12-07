// packages/cli/test/cli/run-auth.test.ts
//
// `mimo run` without --attach talks to its own server in-process, through the
// same middleware a remote caller hits. With MIMOCODE_SERVER_PASSWORD set that
// middleware answers the first POST /session with 401, so the in-process client
// must carry the same Basic credential as the --attach one — and a client that
// does not must still be rejected.
import { afterEach, describe, expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { authHeaders, createSession, inProcessClient } from "../../src/cli/cmd/run-client"

const password = "run-auth-test-password"
const savedPassword = process.env.MIMOCODE_SERVER_PASSWORD
const savedUsername = process.env.MIMOCODE_SERVER_USERNAME

afterEach(async () => {
  await Instance.disposeAll()
  if (savedPassword === undefined) delete process.env.MIMOCODE_SERVER_PASSWORD
  else process.env.MIMOCODE_SERVER_PASSWORD = savedPassword
  if (savedUsername === undefined) delete process.env.MIMOCODE_SERVER_USERNAME
  else process.env.MIMOCODE_SERVER_USERNAME = savedUsername
})

describe("mimo run in-process client auth", () => {
  test("creates a session when MIMOCODE_SERVER_PASSWORD is set", async () => {
    process.env.MIMOCODE_SERVER_PASSWORD = password
    expect(authHeaders()).toBeDefined()

    const result = await inProcessClient().session.create({ title: "auth probe" })
    expect(result.response?.status).toBe(200)
    expect(result.data?.id).toBeTruthy()
  })

  test("the same path is still rejected when auth is required but nothing is sent", async () => {
    // The test must not be able to pass by weakening the middleware: with a
    // password configured, a client that sends no credential is refused.
    process.env.MIMOCODE_SERVER_PASSWORD = password
    expect(authHeaders("")).toBeUndefined()

    const result = await inProcessClient("").session.create({ title: "no auth" })
    expect(result.response?.status).toBe(401)
    expect(result.data).toBeUndefined()
  })

  test("the same path is still rejected with a wrong password", async () => {
    process.env.MIMOCODE_SERVER_PASSWORD = password

    const result = await inProcessClient("wrong-password").session.create({ title: "wrong auth" })
    expect(result.response?.status).toBe(401)
    expect(result.data).toBeUndefined()
  })

  test("createSession reports the server's 401 instead of a missing session", async () => {
    process.env.MIMOCODE_SERVER_PASSWORD = password

    const error = await createSession(inProcessClient("wrong-password"), { title: "wrong auth" }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(Error)
    const message = error instanceof Error ? error.message : String(error)
    expect(message).toContain("401")
    expect(message).toContain("Unauthorized")
    expect(message).not.toContain("Session not found")
  })

  test("createSession returns the id the server minted", async () => {
    process.env.MIMOCODE_SERVER_PASSWORD = password

    const id = await createSession(inProcessClient(), { title: "auth probe" })
    expect(id).toBeTruthy()
    expect(id).toStartWith("ses_")
  })
})