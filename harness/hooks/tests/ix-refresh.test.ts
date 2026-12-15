/**
 * Regression test for ix-refresh's project-root resolution.
 *
 * Run:  bun /home/spooky/.config/mimocode/hooks/tests/ix-refresh.test.ts
 *
 * The bug this pins (measured 2026-10-13): `gitRoot()` returned `/data/projects`
 * for any launch dir under the umbrella, because `/data/projects/.git` exists as
 * an EMPTY directory that git itself rejects. The hook then mapped the whole
 * 851-file umbrella tree on every tool call while the real project stayed stale.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { homedir, tmpdir } from "node:os"
import { execFileSync } from "node:child_process"

import { gitRoot, mapTarget, forbidden } from "../ix-refresh.ts"

let failures = 0
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = actual === expected
  if (!ok) failures++
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}\n        got=${String(actual)}\n        want=${String(expected)}`)
}

const PROJECTS = "/data/projects"

// --- 1. The umbrella must never be a target -------------------------------
check("/data/projects -> null (umbrella is forbidden)", mapTarget(PROJECTS), null)
check("forbidden(/data/projects) is true", forbidden(PROJECTS), true)
check("gitRoot(/data/projects) is null (empty .git is not a repo)", gitRoot(PROJECTS), null)

// --- 2. A real repository resolves to itself ------------------------------
check("gitRoot(Chronobeam) is Chronobeam", gitRoot(join(PROJECTS, "Chronobeam")), join(PROJECTS, "Chronobeam"))
check("mapTarget(Chronobeam) is Chronobeam", mapTarget(join(PROJECTS, "Chronobeam")), join(PROJECTS, "Chronobeam"))
check(
  "mapTarget(Chronobeam/frontend) is the repo root, not frontend",
  mapTarget(join(PROJECTS, "Chronobeam", "frontend")),
  join(PROJECTS, "Chronobeam"),
)

// --- 3. The meV tree (git-less at test time) resolves to the project ------
check("mapTarget(meV) is meV", mapTarget(join(PROJECTS, "meV")), join(PROJECTS, "meV"))
check(
  "mapTarget(meV/cu_defence_spec_v1) is meV",
  mapTarget(join(PROJECTS, "meV", "cu_defence_spec_v1")),
  join(PROJECTS, "meV"),
)

// --- 4. Symlinked access path resolves identically ------------------------
check(
  "mapTarget(~/projects/meV) === mapTarget(/data/projects/meV)",
  mapTarget(join(homedir(), "projects", "meV")),
  mapTarget(join(PROJECTS, "meV")),
)

// --- 5. Arbitrary directories are never mapped ----------------------------
check("mapTarget($HOME) is null", mapTarget(homedir()), null)
check("mapTarget(/tmp) is null", mapTarget(tmpdir()), null)

// --- 6. A .git FILE (worktree / submodule) is a valid repository ----------
// Built under the cache dir: outside /tmp and outside the project root, so the
// only thing that can make it resolve is real repository detection.
const scratch = join(homedir(), ".cache", "ix-refresh-test")
try {
  rmSync(scratch, { recursive: true, force: true })
  const main = join(scratch, "main")
  mkdirSync(main, { recursive: true })
  execFileSync("git", ["init", "-q", main])
  execFileSync("git", ["-C", main, "commit", "-q", "--allow-empty", "-m", "x"])

  const linked = join(scratch, "linked")
  execFileSync("git", ["-C", main, "worktree", "add", "-q", linked, "-b", "wt"])
  check(".git in a linked worktree is a FILE", existsSync(join(linked, ".git")) && !existsSync(join(linked, ".git", "HEAD")), true)
  check("gitRoot(worktree) resolves through the .git file", gitRoot(linked), linked)
  check("mapTarget(worktree) is the worktree", mapTarget(linked), linked)

  // --- 7. An empty .git directory is NOT a repository ---------------------
  const fake = join(scratch, "fake")
  mkdirSync(join(fake, ".git"), { recursive: true })
  check("gitRoot(empty .git dir) is null", gitRoot(fake), null)

  // --- 7b. NON-VACUITY WITNESS for the umbrella bug ----------------------
  // This must be self-contained. The original witness was the live
  // /data/projects/meV tree, but meV became a REAL repo on 2026-10-13 — so the
  // old algorithm started answering correctly there and the witness went
  // vacuous. It is rebuilt here from a synthetic empty-.git parent instead.
  const nested = join(fake, "sub", "deeper")
  mkdirSync(nested, { recursive: true })
  check("OLD gitRoot walks up to the empty-.git parent", oldGitRoot(nested), fake)
  check("NEW gitRoot refuses that parent", gitRoot(nested), null)
  check(
    "NEW mapTarget refuses a dir under an empty-.git parent",
    mapTarget(nested) === fake,
    false,
  )

  // --- 8. A stale .git file pointing nowhere is NOT a repository ----------
  const broken = join(scratch, "broken")
  mkdirSync(broken, { recursive: true })
  writeFileSync(join(broken, ".git"), "gitdir: /nonexistent/gitdir\n")
  check("gitRoot(broken .git file) is null", gitRoot(broken), null)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

// --- 9. Repeated triggers are stable (memo) ------------------------------
const a = mapTarget(join(PROJECTS, "meV"))
const b = mapTarget(join(PROJECTS, "meV"))
check("mapTarget is stable across repeated calls", a, b)

// --- 10. The OLD algorithm, kept only as the non-vacuity witness ----------
// The live-tree witness that used to live here went vacuous on 2026-10-13: once
// `git init` gave meV a real repository, `oldGitRoot(meV/cu_defence_spec_v1)`
// started returning `/data/projects/meV` — correct, and therefore no longer a
// reproduction. The witness is now synthetic (case 7b). This function is kept
// so that witness can be expressed; do not delete it as dead code.
function oldGitRoot(dir: string): string | null {
  let d = dir
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(d, ".git"))) return d
    const parent = join(d, "..")
    if (parent === d) return null
    d = parent
  }
  return null
}
// The `git init` that gave meV a real repository also removed the original
// live witness. Assert the *new* truth instead, so this file records that the
// umbrella is no longer reachable from a project path either way.
check(
  "meV/cu_defence_spec_v1 resolves to meV, never the umbrella",
  mapTarget(join(PROJECTS, "meV", "cu_defence_spec_v1")),
  join(PROJECTS, "meV"),
)
check(
  "OLD gitRoot now agrees for meV too (it is a real repo since 2026-10-13)",
  oldGitRoot(join(PROJECTS, "meV", "cu_defence_spec_v1")),
  join(PROJECTS, "meV"),
)

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)