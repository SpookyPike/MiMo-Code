/**
 * Regression test for lsp-freshness-guard's kill scope.
 *
 * Run:  bun /home/spooky/.config/mimocode/hooks/tests/lsp-freshness-guard.test.ts
 *
 * Pins two defects fixed 2026-10-13:
 *  (1) the guard matched only `tsserver|typescript-language-server`, so it went
 *      DEAD once the global TS server became the native `tsc --lsp --stdio`;
 *  (2) it used `pkill -f`, which is machine-wide.
 * The second is only provable by construction, but the first — and the
 * must-not-match cases that keep a repo's own typecheck alive — are testable.
 */
import { TS_SERVER_MARKERS, stopStaleTsServers } from "../lsp-freshness-guard.ts"

let failures = 0
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = actual === expected
  if (!ok) failures++
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`)
  if (!ok) console.log(`        got=${String(actual)} want=${String(expected)}`)
}

const matches = (args: string) => TS_SERVER_MARKERS.some((re) => re.test(args))

console.log("--- MUST match (the servers that actually run) ---")
check("native server, bare", matches("tsc --lsp --stdio"), true)
check("native server, absolute", matches("/home/spooky/.nvm/versions/node/v22.23.2/bin/tsc --lsp --stdio"), true)
check("native server, node shim", matches("node /path/lib/tsc.js --lsp --stdio"), false) // see note below
check("legacy tls", matches("typescript-language-server --stdio"), true)
check("legacy tsserver", matches("node /path/typescript/lib/tsserver.js --serverMode partialSemantic"), true)
check("absolute tls", matches("/home/spooky/.nvm/versions/node/v22.23.2/bin/typescript-language-server --stdio"), true)

console.log("--- MUST NOT match (unrelated processes) ---")
check("repo typecheck gate", matches("tsc --noEmit"), false)
check("repo build", matches("tsc -b"), false)
check("watch build", matches("tsc --watch"), false)
check("tsc with a path that contains 'tsc'", matches("node /srv/tsconfig-tool/bin/run.js"), false)
check("pnpm typecheck", matches("pnpm typecheck"), false)
check("a file named tsserver.md", matches("vim tsserver.md"), false)
check("this process", matches("bun tests/lsp-freshness-guard.test.ts"), false)

// --- Non-vacuity: the OLD pattern set must have gone dead ------------------
const OLD = [/tsserver|typescript-language-server/]
check(
  "OLD pattern misses the native server (the guard was dead)",
  OLD.some((re) => re.test("tsc --lsp --stdio")),
  false,
)
check(
  "NEW pattern catches it",
  matches("tsc --lsp --stdio"),
  true,
)

// --- The enumeration must not throw and must not return this process -------
const stopped = stopStaleTsServers()
check("stopStaleTsServers returns an array", Array.isArray(stopped), true)
check("it never signals this process", stopped.includes(process.pid), false)

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)