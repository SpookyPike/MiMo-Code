import { execFileSync } from "node:child_process"

// LSP freshness guard (2026-09-03; rescoped 2026-10-13)
//
// Problem: the TypeScript language server only learns about file changes through
// client notifications. When an EXTERNAL process writes the worktree (a Codex
// `codex exec` workspace-write batch, a git checkout/merge/pull/apply, ...), no
// notification is delivered, so LSP diagnostics go stale: they keep reporting
// pre-batch project state (e.g. phantom "medication" lane errors after the lane
// was renamed) while the repo's own typecheck is clean.
//
// Fix: stop the TS language server whenever a tool call launches such an
// external writer. It respawns lazily on the next LSP use — in practice AFTER
// the batch finished writing — so diagnostics are built from the final file
// state. Cheap (no churn on ordinary edits) and self-healing.
//
// ── 2026-10-13 rescope, two real defects fixed ──────────────────────────────
//
// (1) THE GUARD HAD GONE DEAD. It matched `tsserver|typescript-language-server`,
//     but the global TS server is now the NATIVE one, `tsc --lsp --stdio`
//     (typescript-language-server cannot initialize against TypeScript 7 — see
//     ~/.config/mimocode/mimocode.jsonc). The old pattern no longer matched
//     anything that runs, so stale diagnostics would have silently returned.
//
// (2) `pkill -f` WAS MACHINE-WIDE. `-f` matches the full command line of every
//     process on the host, not just this session's servers, and `pkill` gives
//     no way to exclude the caller. Replaced with an explicit enumeration that
//     is scoped three ways: same UID only, an anchored pattern that must match
//     the actual server invocation, and an explicit skip of this process.
//
// Deliberately NOT matched: a bare `tsc --noEmit` / `tsc -b` type-check. That is
// a repo's own gate and killing it would be exactly the "unrelated process" bug
// this rescope exists to prevent. `--lsp` is the discriminator.

/** Anchored so `tsc --noEmit` and friends cannot match. */
const TS_SERVER_MARKERS = [
  /(^|[\s/])typescript-language-server(\s|$)/,
  /(^|[\s/])tsserver(\.js)?(\s|$)/,
  /(^|[\s/])tsc\s+--lsp(\s|$)/,
]

const EXTERNAL_WRITE_MARKERS = [
  /\bcodex exec\b/,
  /\bgit\b[^\n]*\b(checkout|merge|pull|switch|reset|apply|stash|restore|cherry-pick|rebase)\b/,
  /\bpnpm (install|add|remove|update)\b/,
]

/**
 * Stop this user's stale TypeScript language servers.
 *
 * Scoped to the current UID, matched against an anchored pattern, and never
 * includes this process. Returns the PIDs signalled, so a caller can log what
 * actually happened instead of assuming.
 */
function stopStaleTsServers(): number[] {
  let listing: string
  try {
    listing = execFileSync("ps", ["-u", String(process.getuid()), "-o", "pid=,args="], {
      encoding: "utf8",
      timeout: 5000,
    })
  } catch {
    return []
  }

  const stopped: number[] = []
  for (const line of listing.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/)
    if (!m) continue
    const pid = Number(m[1])
    const args = m[2]
    if (pid === process.pid) continue
    if (!TS_SERVER_MARKERS.some((re) => re.test(args))) continue
    try {
      process.kill(pid, "SIGTERM")
      stopped.push(pid)
    } catch {
      // already gone — the desired end state anyway
    }
  }
  return stopped
}

export default {
  "tool.execute.after": async (input, _output) => {
    if (input.tool !== "bash") return
    const command = String(input.args?.command ?? "")
    if (!EXTERNAL_WRITE_MARKERS.some((re) => re.test(command))) return
    stopStaleTsServers()
  },
}

// Exported for tests/lsp-freshness-guard.test.ts.
export { TS_SERVER_MARKERS, stopStaleTsServers }