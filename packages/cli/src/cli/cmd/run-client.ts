import { createOpencodeClient, type OpencodeClient } from "@mimo-ai/sdk/v2"
import { Server } from "../../server/server"

/**
 * HTTP plumbing for `mimo run`.
 *
 * The command talks to its server in two ways: over a socket when `--attach`
 * names one, and in-process (`Server.Default().app.fetch`) otherwise. The
 * in-process route runs the same middleware as a remote caller, so it enforces
 * `MIMOCODE_SERVER_PASSWORD` too — both clients must carry the same credential
 * or the very first `POST /session` is answered with 401.
 */

/** Basic auth for the CLI's own HTTP clients; undefined when no password is configured. */
export function authHeaders(password = process.env.MIMOCODE_SERVER_PASSWORD) {
  if (!password) return undefined
  const username = process.env.MIMOCODE_SERVER_USERNAME ?? "mimocode"
  return { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` }
}

/** The client used when no `--attach` was given: same server, no socket. */
export function inProcessClient(password = process.env.MIMOCODE_SERVER_PASSWORD) {
  // Bun's fetch type carries `preconnect`, which an in-process transport has no
  // use for; the cast is the same one run.ts used before this moved here.
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    return Server.Default().app.fetch(request)
  }) as typeof globalThis.fetch
  return createOpencodeClient({ baseUrl: "http://opencode.internal", fetch: fetchFn, headers: authHeaders(password) })
}

/**
 * Describe why an SDK call produced no data, so a rejected request reports the
 * server's status and message instead of a generic "not found".
 */
export function httpFailure(result: { error?: unknown; response?: Response }) {
  const status = result.response?.status
  const body = result.error
  const message =
    typeof body === "string"
      ? body
      : body && typeof body === "object" && "message" in body
        ? String((body as { message: unknown }).message)
        : body === undefined
          ? undefined
          : JSON.stringify(body)
  if (!status && !message) return undefined
  const statusText = status ? `${status} ${result.response?.statusText ?? ""}`.trim() : undefined
  return [statusText, message].filter(Boolean).join(": ")
}
/** `POST /session`, or the server's reason for refusing it. */
export async function createSession(sdk: OpencodeClient, input: Parameters<OpencodeClient["session"]["create"]>[0]) {
  const result = await sdk.session.create(input)
  if (result.data?.id) return result.data.id
  // A rejected create carries the reason — a 401 from the auth middleware, a
  // validation error, a dead server. Reporting "Session not found" hid the 401
  // for every `mimo run` launched with MIMOCODE_SERVER_PASSWORD set.
  const failure = httpFailure(result)
  if (failure) throw new Error(`session.create failed: ${failure}`)
  return undefined
}
