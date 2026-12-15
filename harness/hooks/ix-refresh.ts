/**
 * Ix freshness hook — refreshes the repository's ix graph at session start
 * and (safety net) at session end.
 *
 * Why: ix answers are only as good as the last `ix map`. Sessions used to run
 * against stale graphs (measured: 686 stale files / 24d old on 2026-09-13), so
 * agents learned to distrust ix and fell back to grep. This hook re-maps the
 * launched repo's workspace so the graph is fresh when the agent navigates.
 *
 * Design:
 *  - session.pre (main agent): refresh at session start, 6h stamp gate.
 *  - session.post (main agent): safety net after longer sessions, 2h stamp
 *    gate (agent-side end-of-phase refresh stays the primary rule).
 *  - tool.execute.after: when a tool touches a file or a shell runs, refresh
 *    THAT repo — so switching repos mid-session does not leave a stale graph
 *    behind. 5min stamp gate per repo (ix maps are incremental).
 *  - Target: the git root of the launch dir (any repo), or the project dir
 *    under $MIMO_PROJECT_ROOT when there is no git (e.g. workbook spec
 *    package). Arbitrary dirs (home, /tmp) are never mapped.
 *  - async spawn (never blocks the first LLM step); one stamp per target;
 *    progress logged to ~/.local/state/mimocode/ix-refresh.log.
 */
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  realpathSync,
  statSync,
  mkdirSync,
  appendFileSync,
  writeFileSync,
  rmSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"

const IX_BIN = "/home/spooky/.local/bin/ix"
const PRE_TTL_MS = 6 * 60 * 60 * 1000
const POST_TTL_MS = 2 * 60 * 60 * 1000
const TOOL_TTL_MS = 5 * 60 * 1000
const MAP_TIMEOUT_MS = 20 * 60 * 1000
const STATE_DIR = join(homedir(), ".local", "state", "mimocode")

/** Spawn a detached `ix map --silent` for `root`, logging start/done/error. */
function spawnMap(root: string, stamp: string, label: string): void {
  const log = join(STATE_DIR, "ix-refresh.log")
  const ts = new Date().toISOString()
  appendFileSync(log, `${ts} start ${label} ${root}\n`)
  writeFileSync(stamp, ts)

  const child = spawn(IX_BIN, ["map", "--silent"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
  })
  let err = ""
  child.stderr?.on("data", (d) => {
    err += String(d)
  })
  // A spawn failure (e.g. a missing ix binary) emits "error", not "exit":
  // without this the run logged nothing AND left the stamp behind, so the
  // TTL gate then suppressed every retry for the next window.
  child.on("error", (e) => {
    appendFileSync(log, `${ts} error ${label} ${root} ${String(e).slice(0, 200)}\n`)
    try {
      rmSync(stamp)
    } catch {
      /* no stamp to clear */
    }
  })
  const timer = setTimeout(() => child.kill("SIGKILL"), MAP_TIMEOUT_MS)
  child.on("exit", (code) => {
    clearTimeout(timer)
    appendFileSync(log, `${ts} done ${label} ${root} exit=${code} ${err.trim().slice(0, 200)}\n`)
  })
  child.unref()
}

/** True when this target was mapped within `ttlMs` (stamp still fresh). */
function recentlyMapped(stamp: string, ttlMs: number): boolean {
  try {
    return Date.now() - statSync(stamp).mtimeMs < ttlMs
  } catch {
    return false
  }
}

/** realpath, falling back to the input when the path does not resolve. */
function real(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** The user's project root, resolved through symlinks (`~/projects` is one). */
function projectRoot(): string {
  return real((process.env.MIMO_PROJECT_ROOT || join(homedir(), "projects")).replace(/\/+$/, ""))
}

/**
 * The repository root of `dir`, or null when `dir` is not inside a repository.
 *
 * `git rev-parse --show-toplevel` is authoritative: it validates the repository
 * rather than trusting the presence of a `.git` entry, follows symlinks,
 * understands the `.git`-FILE form used by worktrees and submodules, honours
 * GIT_DIR, and exits non-zero for a bare `.git` directory that is not a real
 * repository.
 *
 * The previous hand-rolled walk tested `existsSync(join(d, ".git"))` only. The
 * empty `/data/projects/.git` directory — which git itself rejects ("fatal: not
 * a git repository") — therefore won every lookup, so every tool call mapped the
 * whole 851-file umbrella tree instead of the launched project, while the real
 * project's graph went stale. Corrected 2026-10-13.
 */
function gitRoot(dir: string): string | null {
  const res = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
  })
  if (res.status !== 0) return null
  const top = String(res.stdout ?? "").trim()
  return top ? real(top) : null
}

/**
 * Roots that must never be ingested: the project root itself (an umbrella of
 * many unrelated trees), the home directory, the filesystem root, and /tmp.
 */
function forbidden(root: string): boolean {
  return root === "/" || root === homedir() || root === projectRoot() || root.startsWith("/tmp/")
}

/** Bounded memo — `tool.execute.after` resolves a target on every call. */
const targetCache = new Map<string, string | null>()

/**
 * Where to run `ix map` for a launch directory:
 *  - the repository root, when the dir is inside a real git repo;
 *  - otherwise the nearest ancestor that is a direct child of the user's
 *    project root ($MIMO_PROJECT_ROOT, default ~/projects) — covers
 *    git-less work dirs like the workbook spec package.
 * Returns null for arbitrary dirs (home, /tmp, the project root itself),
 * so we never ingest huge trees or create junk workspaces.
 */
function mapTarget(dir: string): string | null {
  const start = real(dir)
  if (targetCache.has(start)) return targetCache.get(start)!

  let out: string | null = null
  const git = gitRoot(start)
  if (git && !forbidden(git)) {
    out = git
  } else {
    const base = projectRoot()
    if (start !== base && start.startsWith(base + "/")) {
      let d = start
      for (;;) {
        const parent = join(d, "..")
        if (parent === base) {
          out = d
          break
        }
        if (parent === d || !parent.startsWith(base + "/")) break
        d = parent
      }
    }
  }

  if (targetCache.size > 500) targetCache.clear()
  targetCache.set(start, out)
  return out
}

// Exported for tests/ix-refresh.test.ts. MiMoCode loads the hook through
// `default`; the named exports are inert at runtime.
export { gitRoot, mapTarget, forbidden }

export default {
  "session.pre": async (input: any, _output: any) => {
    if (input?.agentID !== "main") return
    const root = mapTarget(process.cwd())
    if (!root) return

    mkdirSync(STATE_DIR, { recursive: true })
    const key = createHash("sha1").update(root).digest("hex").slice(0, 10)
    const stamp = join(STATE_DIR, `ix-refresh.stamp-${key}`)
    try {
      if (Date.now() - statSync(stamp).mtimeMs < PRE_TTL_MS) return
    } catch {
      /* no stamp yet — first session for this repo */
    }

    const log = join(STATE_DIR, "ix-refresh.log")
    const ts = new Date().toISOString()
    appendFileSync(log, `${ts} start map ${root}\n`)
    writeFileSync(stamp, ts)

    const child = spawn(IX_BIN, ["map", "--silent"], {
      cwd: root,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    })
    let err = ""
    child.stderr?.on("data", (d) => {
      err += String(d)
    })
    // A spawn failure (e.g. a missing ix binary) emits "error", not "exit":
    // without this the run logged nothing AND left the stamp behind, so the
    // TTL gate then suppressed every retry for the next 6 hours.
    child.on("error", (e) => {
      appendFileSync(log, `${ts} error map ${root} ${String(e).slice(0, 200)}\n`)
      try {
        rmSync(stamp)
      } catch {
        /* no stamp to clear */
      }
    })
    const timer = setTimeout(() => child.kill("SIGKILL"), MAP_TIMEOUT_MS)
    child.on("exit", (code) => {
      clearTimeout(timer)
      appendFileSync(log, `${ts} done map ${root} exit=${code} ${err.trim().slice(0, 200)}\n`)
    })
    child.unref()
  },
  "session.post": async (input: any, _output: any) => {
    if (input?.agentID !== "main") return
    const root = mapTarget(process.cwd())
    if (!root) return

    mkdirSync(STATE_DIR, { recursive: true })
    const key = createHash("sha1").update(root).digest("hex").slice(0, 10)
    const stamp = join(STATE_DIR, `ix-refresh-post.stamp-${key}`)
    try {
      if (Date.now() - statSync(stamp).mtimeMs < POST_TTL_MS) return
    } catch {
      /* no post stamp yet — first session end for this repo */
    }

    const log = join(STATE_DIR, "ix-refresh.log")
    const ts = new Date().toISOString()
    appendFileSync(log, `${ts} start post-map ${root}\n`)
    writeFileSync(stamp, ts)

    const child = spawn(IX_BIN, ["map", "--silent"], {
      cwd: root,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    })
    let err = ""
    child.stderr?.on("data", (d) => {
      err += String(d)
    })
    child.on("error", (e) => {
      appendFileSync(log, `${ts} error post-map ${root} ${String(e).slice(0, 200)}\n`)
      try {
        rmSync(stamp)
      } catch {
        /* no stamp to clear */
      }
    })
    const timer = setTimeout(() => child.kill("SIGKILL"), MAP_TIMEOUT_MS)
    child.on("exit", (code) => {
      clearTimeout(timer)
      appendFileSync(log, `${ts} done post-map ${root} exit=${code} ${err.trim().slice(0, 200)}\n`)
    })
    child.unref()
  },
  /**
   * Refresh the graph of whichever repo a tool just touched. The session hooks
   * only see the launch dir, so working in a second repo mid-session used to
   * leave that graph stale. Cheap: string checks + one stat, and the spawn is
   * detached and gated per repo, so a burst of edits costs one map.
   */
  "tool.execute.after": async (input: any, _output: any) => {
    const tool = input?.tool
    if (
      tool !== "read" &&
      tool !== "edit" &&
      tool !== "write" &&
      tool !== "bash" &&
      tool !== "exec"
    ) {
      return
    }

    const args = input?.args ?? {}
    let start: string | null = null
    if (typeof args.file_path === "string" && args.file_path.startsWith("/")) {
      start = dirname(args.file_path)
    } else if (typeof args.workdir === "string" && args.workdir.startsWith("/")) {
      start = args.workdir
    } else {
      start = process.cwd()
    }

    const root = mapTarget(start)
    if (!root) return

    mkdirSync(STATE_DIR, { recursive: true })
    const key = createHash("sha1").update(root).digest("hex").slice(0, 10)
    const stamp = join(STATE_DIR, `ix-refresh-tool.stamp-${key}`)
    if (recentlyMapped(stamp, TOOL_TTL_MS)) return

    spawnMap(root, stamp, "tool-map")
  },
}