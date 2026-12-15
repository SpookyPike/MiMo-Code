import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Tool nudge (2026-11-26)
//
// Problem: measured over 212,630 recorded tool calls, bash is 54.17% of all
// traffic while lsp is 0.02%, ast-grep 0 and repowise 0. The navigation table in
// AGENTS.md §Code navigation already says which tool to use and loses to the
// habit, because it sits in the system prompt and the model never re-reads it at
// the moment it chooses a tool. This hook puts the same sentence in the TOOL
// RESULT instead: `tool.execute.after` receives a mutable `output` object that is
// handed to the model, so appending one line there lands where the decision is
// made next time.
//
// Narrow on purpose. A nudge on correct work teaches the model that nudges are
// noise, so this matches only a command with a real drop-in equivalent — a bare
// `grep -r…` or `find . -name …`, optionally behind `cd <path> &&` (measured:
// that prefix is the dominant shape, and `cd x && cmd` is itself the form
// AGENTS.md forbids, so the grep/glob tool's own path argument replaces it).
// Explicitly NOT matched:
//   `rg`        — flags the `grep` tool cannot express
//   `ls -R`     — the `glob` tool is not a drop-in
//   a chain with any segment that is not `cd <path>` — `grep … && echo ok` is
//   two tool calls, so the nudge would advise dropping work
//   a pipe, a redirect, a substitution or a newline — the output is consumed by
//   something the dedicated tool cannot express (`echo hi | grep x`)
//   `grep --color=auto foo .` — not recursive, so not the shape the tool replaces
//   `grep -rL …` / `grep -rc …` and every flag in SILENT_FLAG — the grep tool
//   reports file:line:text for matching lines and nothing else, so a files-
//   without-match or count-only run is different work, not the same work faster
//   any `find` predicate beyond `-name` (`-type`, `-prune`, `-o`, `-mtime`,
//   `-size`, `-not`, `-delete`, `-exec`, …) — glob cannot reproduce the filter
//
// Capped once per session per family, for a session younger than the cap file's
// sweep window (CAP_TTL_MS, seven days). The cap is a file, not a module variable:
// hooks are re-transpiled and re-imported whenever the file's mtime changes and
// the process restarts on every upgrade, so any in-memory counter resets and the
// nudge comes back. A file under the runtime dir survives both; a missing file
// reads as zero.

export const NUDGE = "↳ for this shape prefer the grep / glob / ast-grep tool; see AGENTS.md §Code navigation"

/**
 * The context-window instrument, announced where the model reads it.
 *
 * Measured 2026-11-27: `debug context` appears zero times in AGENTS.md and zero
 * times in reference/TOOLS.md, so the only way a session learns the command
 * exists is project memory or `mimo debug --help`. This line closes that gap once
 * per session, at the 25th bash call — late enough that a context figure is worth
 * something, early enough that a long session still has budget to act on it.
 */
export const NUDGE_CONTEXT =
  "↳ this session has 25 shell calls behind it; `mimo debug context` prints the window, the effective limit, the compaction trigger and the last request's usage"

/** Calls counted before the context line is offered. */
const CONTEXT_AFTER_CALLS = 25

/**
 * Any of these means the single segment is more than one dedicated tool call.
 * `$` alone is allowed: an end-anchored pattern (`grep -r 'foo$' .`) is ordinary
 * work, only `$(…)` / `${…}` are substitution.
 */
const SHELL_SYNTAX = /[|&;<>`\n]|\$[({]/

/**
 * The only `find` grammar glob reproduces: a path, `-name`, a pattern, and nothing
 * else. The `$` anchor is the predicate test — `-type`, `-prune`, `-o`, `-mtime`,
 * `-delete`, `-exec` and every other predicate fail to match and stay silent.
 */
const FIND_NAME_ONLY = /^find\s+\.\s+-name\s+(?:'[^']*'|"[^"]*"|\S+)$/

/** `grep`, any number of leading flag tokens, then the pattern: flags may precede it. */
const GREP_HEAD = /^grep((?:\s+-[^\s]+)*)\s+\S/

/** A recursive grep is the shape the grep tool replaces; `--color=auto` alone is not. */
const RECURSIVE_FLAG = /^-[^-]*[rR]|^--(?:dereference-)?recursive$/

/**
 * Flags whose semantics the grep tool cannot reproduce: it reports file:line:text
 * for matching lines, with no count, no invert, no only-match, no quiet, no
 * context, no per-file limit, and it fixes neither the pattern interpretation nor
 * the match boundary. A command carrying one of these is doing different work, so
 * the nudge stays silent — a nudge on correct work is what teaches the model to
 * ignore nudges. `l` is deliberately absent: `-rl` lists matching files, and the
 * tool's per-file grouping covers that closely enough to keep the nudge.
 */
const SILENT_FLAG =
  /^-[^-]*[cLvoqABCmwxF]|^--(?:count|files-without-match|invert-match|only-matching|quiet|silent|context|after-context|before-context|max-count|word-regexp|line-regexp|fixed-strings)$/

/** A bare `cd <path>` prefix segment — the one the grep/glob tools absorb as their path. */
const CD_SEGMENT = /^cd\s+(?:"[^"]*"|'[^']*'|\S+)$/

export type Family = "grep" | "glob" | "context"

/** The tool family one single command duplicates, or undefined. */
function single(command: string): Family | undefined {
  if (SHELL_SYNTAX.test(command)) return undefined
  const head = GREP_HEAD.exec(command)
  if (head) {
    const flags = head[1].split(/\s+/).filter(Boolean)
    if (flags.some((flag) => SILENT_FLAG.test(flag))) return undefined
    if (flags.some((flag) => RECURSIVE_FLAG.test(flag))) return "grep"
  }
  if (FIND_NAME_ONLY.test(command)) return "glob"
  return undefined
}

/**
 * The tool family a bash command duplicates, or undefined if it does not
 * duplicate one cleanly. Returning undefined is always safe: silence.
 */
export function family(command: string): Family | undefined {
  const segments = command
    .split(/&&|;/)
    .map((segment) => segment.trim())
    .filter(Boolean)
  if (segments.length === 0) return undefined
  if (segments.length === 1) return single(segments[0])
  // A chain qualifies only when every prefix segment is a bare `cd`, i.e. the whole
  // command is one dedicated call with a path. The split is naive, so a `&&` or `;`
  // inside a quoted pattern lands here as a non-`cd` segment and stays silent.
  const prefixes = segments.slice(0, -1)
  if (!prefixes.every((segment) => CD_SEGMENT.test(segment) && !/[$`]/.test(segment))) return undefined
  return single(segments[segments.length - 1])
}

/**
 * Per-user state dir. `XDG_RUNTIME_DIR` is already private to the user; the tmp
 * fallback is shared, so it gets a uid suffix and is created 0700.
 */
export const STATE_DIR = process.env.XDG_RUNTIME_DIR
  ? path.join(process.env.XDG_RUNTIME_DIR, "mimocode-tool-nudge")
  : path.join(tmpdir(), `mimocode-tool-nudge-${typeof process.getuid === "function" ? process.getuid() : "nouid"}`)

/**
 * Cap files older than this are swept, and the sweep is the only bound on growth.
 *
 * Seven days, because the honest claim is "once per session per family while the
 * session is younger than this": at the previous 12 hours a session that ran
 * overnight was nudged a second time for a family it had already seen, and two
 * sessions sharing one runtime dir could sweep each other's caps within the same
 * day. One empty file per session per family costs nothing to keep for a week.
 *
 * Residual, stated rather than hidden: a session idle longer than this can be
 * nudged once more for a family it already had, and a sweep started by one
 * session removes a cap file that another live session has left untouched for a
 * week. The cap file is already keyed by session id, so the remaining lever is
 * deletion at session end, which needs a termination hook the harness does not
 * fire; the window is the bound that exists.
 */
const CAP_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Count this session's bash calls and return the new total.
 *
 * A file, for the same reason the caps are files: hooks are re-imported and the
 * process restarts on every upgrade, so an in-memory counter resets. Best effort —
 * an unreadable counter reads as 1 and the nudge is simply offered later.
 */
export function bumpCalls(sessionID: string): number {
  const file = path.join(STATE_DIR, `${sessionID.replace(/[^A-Za-z0-9_-]/g, "_")}.calls`)
  let n = 0
  try {
    n = Number.parseInt(readFileSync(file, "utf8"), 10) || 0
  } catch {
    n = 0
  }
  const next = n + 1
  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
    writeFileSync(file, String(next))
  } catch {
    // A counter that cannot be written only delays the nudge.
  }
  return next
}

/**
 * A `mimo debug <something>` call that is not `context` — the model is already
 * looking for a diagnostic, so naming the one it did not ask for is contextual
 * rather than noise. Returns false for the command itself.
 */
export function debugWithoutContext(command: string): boolean {
  const match = /(?:^|[\s;&|(])mimo\s+debug(?:\s+(\S+))?/.exec(command)
  if (!match) return false
  return match[1] !== "context"
}

/**
 * Record that this session has been nudged for this family.
 *
 * Returns true when it already had been — the caller then stays silent. The file's
 * existence is the whole counter, so there is nothing to parse. `wx` makes the
 * create the claim: of two simultaneous calls exactly one succeeds, and the loser
 * gets EEXIST, which lands in the catch as "already nudged". Every other write
 * failure is treated the same way — a missed nudge beats one on every call.
 */
export function alreadyNudged(sessionID: string, fam: Family): boolean {
  const file = path.join(STATE_DIR, `${sessionID.replace(/[^A-Za-z0-9_-]/g, "_")}.${fam}`)
  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
    writeFileSync(file, "", { flag: "wx" })
  } catch {
    return true
  }
  sweepStaleCaps()
  return false
}

/**
 * Bound the directory: two files per session would otherwise accumulate for as
 * long as the runtime dir lives. The window is the whole bound, so it runs on the
 * rare path (a new cap file) and never on a capped call. Best effort — a failed
 * sweep never fails a nudge.
 */
function sweepStaleCaps(): void {
  const cutoff = Date.now() - CAP_TTL_MS
  try {
    for (const name of readdirSync(STATE_DIR)) {
      const file = path.join(STATE_DIR, name)
      if (statSync(file).mtimeMs < cutoff) unlinkSync(file)
    }
  } catch {
    // A concurrent sweep removing the same file is not an error.
  }
}

export default {
  "tool.execute.after": async (input: any, output: any) => {
    if (input?.tool !== "bash") return
    const command = String(input.args?.command ?? "").trim()
    if (!command) return
    const sessionID = String(input.sessionID ?? "")
    if (!sessionID) return
    if (typeof output?.output !== "string") return

    const fam = family(command)

    // One line per result. A call that already earns a family nudge does not also
    // carry the announcement, and it does not advance the counter — the count is of
    // ordinary shell calls, and a two-line nudge is what teaches a model to skip
    // nudges. The trigger is evaluated BEFORE the cap is claimed, because
    // `alreadyNudged` creates the cap file as its claim: asking on a call that must
    // stay silent would consume the session's only chance.
    const contextTrigger =
      !fam && (debugWithoutContext(command) || bumpCalls(sessionID) === CONTEXT_AFTER_CALLS)
    if (contextTrigger && !alreadyNudged(sessionID, "context")) {
      const sep = output.output.endsWith("\n") || output.output === "" ? "" : "\n"
      output.output = `${output.output}${sep}${NUDGE_CONTEXT}`
      return
    }

    if (!fam) return
    if (alreadyNudged(sessionID, fam)) return
    const separator = output.output.endsWith("\n") || output.output === "" ? "" : "\n"
    output.output = `${output.output}${separator}${NUDGE}`
  },
}
