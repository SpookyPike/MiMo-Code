import { ConfigMCP } from "./mcp"
import { isRecord } from "@/util/record"

const credentialKeys = new Set([
  "apikey",
  "key",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "secret",
  "clientsecret",
  "password",
  "credential",
  "authorization",
  "cookie",
])

// Exact matching misses the same secret under a diagnostic body's own naming:
// `api_key_value` normalises to `apikeyvalue`, `X-Auth-Token` to `xauthtoken`.
// A name is credential-bearing if it contains one of these words, or is/ends
// with `key` — the words are long enough that substring matching is safe, `key`
// is not, which is what the safe list below is for.
const credentialWords = ["apikey", "token", "secret", "password", "credential", "authorization", "cookie", "signature"]

// Exact-form values that contain a credential word without being one. Masking
// these hides the diagnostic without protecting anything: a token count, a
// budget, a model named *-tokenizer, a field literally called `keyless`.
const nonCredentialNames = new Set([
  "maxtokens",
  "tokenbudget",
  "tokenizer",
  "contextlimit",
  "keyless",
  "tokens",
  "prompttokens",
  "completiontokens",
  "cachedtokens",
  "reasoningtokens",
  "totaltokens",
  // A cache identifier names a slot, not a capability: `cacheKey` and the
  // prompt-cache key a provider derives from the session ID.
  "cachekey",
  "promptcachekey",
])

// Names whose string value is safe to print as-is (through `redactString`, so a
// URL or a flag inside them is still handled). A name belongs here only when the
// value carries no capability.
const safeStrings = new Set(["project", "location", "region", "cachekey", "promptcachekey"])
const safeBooleans = new Set(["setcachekey", "timeout", "headertimeout", "disabled"])
const safeNumbers = new Set(["timeout", "headertimeout", "chunktimeout", "maxtokens", "tokenbudget", "contextlimit"])
const tokenPattern =
  /\b(?:sk[-_]|hf_|gh[pousr]_|github_pat_|xox[baprs]-)[a-z\d_-]+\b|\beyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+\b/gi
const urlPattern = /([a-z][a-z\d+.-]*:\/\/)([^/\s?#"'<>]+)([^?\s#"'<>]*)(\?[^\s#"'<>]*)?/gi

function normalize(key: string) {
  return key.toLowerCase().replace(/[-_]/g, "")
}

/** Does this normalised name denote a credential, rather than merely mention one? */
function isCredentialName(name: string) {
  if (nonCredentialNames.has(name)) return false
  if (credentialKeys.has(name) || name.endsWith("key")) return true
  return credentialWords.some((word) => name.includes(word))
}

// A single-letter alias carries no name to match, so the conventional `-k` for
// `--key` needs its own entry. Everything else is matched by name under one or
// two dashes — `-api-key` leaks exactly as `--api-key` does.
const credentialShortFlags = new Set(["k"])

/** Is this flag token (`--api-key`, `-api-key`, `-k`) a credential by name? */
function isCredentialFlag(flag: string) {
  const body = normalize(flag.replace(/^-+/, ""))
  if (!body) return false
  return credentialShortFlags.has(body) || isCredentialName(body)
}

function presence(value: unknown) {
  return value == null || value === "" ? "<redacted: empty>" : "<redacted: set>"
}

function decodeSegment(segment: string) {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function scrubURLPath(path: string) {
  const segments = path.split("/")
  return segments
    .map((segment, index) => {
      if (!segment) return segment
      const previous = normalize(decodeSegment(segments[index - 1] ?? ""))
      const decoded = decodeSegment(segment)
      if (previous === "key" || isCredentialName(previous)) return presence(segment)
      if (/^(?=[\w-]{24,}$)(?=.*[a-z])(?=.*\d)/i.test(decoded)) return presence(segment)
      return decoded.replace(tokenPattern, presence(segment)) === decoded ? segment : presence(segment)
    })
    .join("/")
}

export function redactString(input: string): string {
  // `(?<![\w-])` keeps a hyphenated word (`my-api-key`) out of the flag match: a
  // single-dash flag starts a token, it does not continue one.
  const command = input.replace(
    /(?<![\w-])(-{1,2}[a-z][\w-]*)(?:=(?=\s|$)|(?:=|[ \t]+(?![ \t]|--))("(?:\\.|[^"\\])*"|'[^']*'|[^\s"']+))/gi,
    (match, flag: string, value?: string) =>
      isCredentialFlag(flag) ? `${flag} ${presence(value === '""' || value === "''" ? "" : value)}` : match,
  )
  const urls = command.replace(urlPattern, (_, scheme: string, authority: string, path: string, query: string = "") => {
    // Every query value on a URL handed to a remote server is a capability until
    // proven otherwise: signed URLs sign with `sig`, `X-Amz-Signature`,
    // `access_token` and names that cannot be enumerated. Mask the values, keep
    // the parameter names so the URL stays diagnosable.
    const search = query.replace(/([?&])([^=&]+)=([^&]*)/g, (_, separator: string, key: string, value: string) =>
      `${separator}${key}=${value ? "****" : ""}`,
    )
    return scheme + authority.slice(authority.lastIndexOf("@") + 1) + scrubURLPath(path) + search
  })
  // A message that embeds JSON — `failed {"api_key_value":"..."}` — carries the
  // pair inside a larger string, so JSON.parse never sees it and only the quoted
  // name can identify it. `redactBody` handles a whole document; this handles the
  // fragment a provider error or a stack frame quotes.
  const pairs = urls.replace(
    /("([^"\\]+)"\s*:\s*)"((?:\\.|[^"\\])*)"/g,
    (match, head: string, name: string, value: string) =>
      isCredentialName(normalize(name)) ? `${head}"${presence(value)}"` : match,
  )
  return ConfigMCP.redactString(pairs).replace(tokenPattern, () => presence(true))
}

/**
 * A baseURL for a *client* that has to make the request, not for display.
 *
 * `redactBaseURL` keeps only the origin, which is right for a diagnostic but
 * unusable by a caller: every OpenAI-compatible provider lives under `/v1`, so the
 * TUI's voice client would POST to `/chat/completions` on the host root. This keeps
 * the path, drops userinfo and query, and redacts what is left.
 */
export function clientBaseURL(input: string): string {
  if (!input) return input
  const url = URL.canParse(input) ? new URL(input) : undefined
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return presence(input)
  return redactString(`${url.origin}${url.pathname.replace(/\/+$/, "")}`)
}

export function redactBaseURL(input: string): string {
  if (!input) return input
  const url = URL.canParse(input) ? new URL(input) : undefined
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return presence(input)
  return redactString(url.origin)
}

export function redactMap(input: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, presence(value)]))
}

function redactOptions(input: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => {
      const name = normalize(key)
      if (typeof value === "string" && name === "baseurl") return [key, redactBaseURL(value)]
      if (typeof value === "string" && safeStrings.has(name)) return [key, redactString(value)]
      if (typeof value === "number" && safeNumbers.has(name)) return [key, value]
      if (typeof value === "boolean" && safeBooleans.has(name)) return [key, value]
      if (isRecord(value) && (name === "headers" || name === "environment" || name === "env"))
        return [key, redactMap(value)]
      return [key, presence(value)]
    }),
  )
}

function redactCommand(input: unknown[]) {
  return input.map((value, index) => {
    const previous: unknown = input[index - 1]
    if (
      typeof value === "string" &&
      !value.startsWith("--") &&
      typeof previous === "string" &&
      previous.startsWith("-") &&
      isCredentialFlag(previous)
    )
      return presence(value)
    return redactConfig(value)
  })
}

export function redactConfig(input: Record<string, unknown>): Record<string, unknown>
export function redactConfig(input: unknown): unknown
export function redactConfig(input: unknown): unknown {
  if (typeof input === "string") return redactString(input)
  if (Array.isArray(input)) return input.map(redactConfig)
  if (!isRecord(input)) return input

  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => {
      const name = normalize(key)
      // Type-agnostic on purpose: a credential filed under an object or an array
      // (`{"private_key":{"value":"..."}}`) is the same secret in a wrapper, and
      // recursing into it would publish the wrapper's every leaf.
      if (isCredentialName(name)) return [key, presence(value)]
      if (isRecord(value) && (name === "headers" || name === "environment" || name === "env"))
        return [key, redactMap(value)]
      if (isRecord(value) && name === "options") return [key, redactOptions(value)]
      if (isRecord(value) && name === "variants") {
        return [
          key,
          Object.fromEntries(
            Object.entries(value).map(([variant, options]) => [
              variant,
              isRecord(options) ? redactOptions(options) : presence(options),
            ]),
          ),
        ]
      }
      // `compaction.max_context` is a map of model refs ("provider/model") to token
      // quantities. Its keys are ids, not field names, so the credential-name
      // sweep must not see them: a provider called *-token-plan masked every
      // budget to `<redacted: set>`, which the TUI read as an unparseable budget
      // and replaced with the model window.
      if (isRecord(value) && name === "maxcontext") {
        return [
          key,
          Object.fromEntries(
            Object.entries(value).map(([k, v]) => [k, typeof v === "string" ? redactString(v) : v]),
          ),
        ]
      }
      if (typeof value === "string" && name === "baseurl") return [key, redactBaseURL(value)]
      if (Array.isArray(value) && name === "env" && value.every((item) => typeof item === "string"))
        return [key, [...value]]
      if (Array.isArray(value) && name === "command") return [key, redactCommand(value)]
      return [key, redactConfig(value)]
    }),
  )
}

export function redactBody(input: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    return redactString(input)
  }
  // Serialize the parsed copy so duplicate JSON keys cannot leave an earlier value in the original text.
  return JSON.stringify(redactConfig(parsed))
}
