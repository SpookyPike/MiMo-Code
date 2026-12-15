/**
 * Prose lint on write — the mechanism that makes the writing contract bite.
 *
 * WHY THIS EXISTS.  The contract in `writing-skills.ts` ends with "run vale before
 * delivering".  A prompt instruction is a policy, not a mechanism: the 2026-11-24 Forte
 * report shipped 27 percent negated sentences and three paragraphs of debug chronology
 * while every rule against them existed in a document nobody had to open.  This hook makes
 * the check automatic, and the findings arrive in the next system prompt, which is the one
 * channel the harness always delivers.
 *
 * TWO PATHS, BECAUSE PROSE IS NOT ONLY WRITTEN BY `write`.  `write` and `edit` name their
 * target, so those lint it directly.  Everything else — `sed -i`, `cat >>`, `tee`, a
 * `python - <<PY` that opens the file, an external process — reaches the same file through
 * a shell, and a hook that only watches `write` is a hook an agent bypasses without
 * noticing.  So a bash or exec command is scanned for prose-looking tokens and each
 * existing one is linted.  When a command names no recognisable path (it was assembled
 * inside a heredoc script), a bounded `find` picks up whatever prose file changed since
 * the previous scan.  Measured at 81 ms on a 17k-file tree, so it is unconditional rather
 * than gated on a guess about which shell verbs write.
 *
 * FAILURE POLICY.  Fail open, always.  A missing binary, a timeout, a file Vale cannot
 * parse, a non-prose path: return silently.  It must never block a write and never turn a
 * lint problem into a tool error.
 *
 * KNOWN LIMITS.  A path built at runtime (`base + ".md"`) is caught only by the find, and
 * the find is scoped to the session directory and depth 6.  A write outside the session
 * directory through a shell is invisible.  Findings expire after two minutes so a stale
 * report cannot outlive the edit that caused it.
 *
 * Installation: cp hooks/prose-lint.ts ~/.config/mimocode/hooks/
 */
import { execFileSync } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { resolve } from "node:path"

const VALE = "/home/spooky/.local/bin/vale"
const PROSE_FILE = /\.(md|markdown|tex|qmd)$/i
const PROSE_TOKEN = /[^\s"'`;|&<>()]+\.(?:md|markdown|tex|qmd)\b/gi
/**
 * Shell shapes that can write a file whose name is not in the command text. A null
 * redirect into `/dev/null` and a descriptor copy (`2>&1`) are excluded, because
 * `wc -w REPORT.md 2>/dev/null` reads rather than writes and arming the scan there costs
 * 80 ms per call for nothing. `2>"$out"` IS a write and still matches.
 */
const WRITE_HINT = /(?:>(?!&)(?!\s*\/dev\/null)|\btee\b|\bsed\s+-i|\bcp\b|\bmv\b|\binstall\b|\bpatch\b|<<-?\s*['"]?\w+)/
const STALE_MS = 120_000
const MAX_FINDINGS = 12
const MAX_FILES = 8

type Finding = { file: string; report: string; at: number }

/** Module state: survives across requests in the same harness process. */
let pending: Finding[] = []
/** file -> mtimeMs already linted, so a second scan of an unchanged file is silent. */
const seen = new Map<string, number>()
let lastScan = Date.now()
let unscannedWrite = false

function lint(file: string): string {
  try {
    return execFileSync(VALE, ["--minAlertLevel=warning", "--output=line", file], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch (e: unknown) {
    // Vale exits 1 whenever it reports an error.  The findings are on stdout.
    const stdout = (e as { stdout?: unknown })?.stdout
    return typeof stdout === "string" ? stdout : ""
  }
}

function record(file: string) {
  const key = resolve(file)
  let mtime = 0
  try {
    mtime = statSync(key).mtimeMs
  } catch {
    return
  }
  if (seen.get(key) === mtime) return
  seen.set(key, mtime)

  const out = lint(file)
  const lines = out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[^:]+:\d+:\d+:[A-Za-z]/.test(l))

  pending = pending.filter((p) => p.file !== file)
  if (lines.length === 0) return
  pending.push({ file, report: lines.slice(0, MAX_FINDINGS).join("\n"), at: Date.now() })
}

/** Prose files that changed since the previous scan, bounded in depth and count. */
function changedProse(): string[] {
  try {
    const out = execFileSync(
      "find",
      [
        ".",
        "-maxdepth",
        "6",
        "-type",
        "f",
        "-newermt",
        `@${Math.floor(lastScan / 1000)}`,
        "(",
        "-name",
        "*.md",
        "-o",
        "-name",
        "*.markdown",
        "-o",
        "-name",
        "*.tex",
        "-o",
        "-name",
        "*.qmd",
        ")",
        "-print",
      ],
      { encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] },
    )
    return out.split("\n").filter(Boolean).slice(0, MAX_FILES)
  } catch {
    return []
  }
}

export default {
  "tool.execute.after": async (input: any, _output: any) => {
    const tool = input?.tool
    const args = input?.args ?? {}

    if (tool === "write" || tool === "edit") {
      const file = args.file_path
      if (typeof file === "string" && PROSE_FILE.test(file)) record(file)
      return
    }

    if (tool !== "bash" && tool !== "exec") return
    const cmd = String(args.command ?? args.cmd ?? args.code ?? "")
    if (!cmd) return

    const tokens = [...new Set(Array.from(cmd.matchAll(PROSE_TOKEN), (m) => m[0]))]
    const hits = tokens.filter((t) => existsSync(t) || existsSync(resolve(process.cwd(), t)))
    if (hits.length > 0) {
      for (const f of hits.slice(0, MAX_FILES)) record(f)
      // A command can name an existing prose file AND write a different one under a name
      // it computed (`python - <<PY` opening `base + ".md"`, `sed -i` over a glob). Linting
      // the named file is not evidence that it was the only file written, so a write-shaped
      // command still arms the fallback scan.
      if (!WRITE_HINT.test(cmd)) return
    }
    // No recognisable path in the command, or one it named is not the only target, so the
    // path was assembled somewhere inside it. The find is the only way to see that write,
    // and it costs 80 ms on a 17k-file tree, so it runs after every shell call that wrote
    // prose without naming it.
    unscannedWrite = true
  },

  "experimental.chat.system.transform": async (_input: any, output: { system: string[] }) => {
    if (unscannedWrite) {
      unscannedWrite = false
      for (const f of changedProse()) record(f)
    }
    lastScan = Date.now()

    const now = Date.now()
    pending = pending.filter((p) => now - p.at < STALE_MS)
    if (pending.length === 0) return

    const body = pending.map((p) => p.report).join("\n")
    pending = []

    output.system.push(
      `PROSE LINT. The last write to a prose file produced these findings (path:line:col:rule:message). ` +
        `Every House rule warns: repair what is a defect, and keep a warning only with a stated reason — ` +
        `a correct scope statement, a contrast that is the result, a prohibition that is the point. ` +
        `A ledger path is exempt by design, so silence on NOTES.md is not a pass.\n` +
        body,
    )
  },
}