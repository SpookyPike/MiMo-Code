/**
 * Self-check for tool-nudge.
 *
 * Run:  bun /home/spooky/.config/mimocode/hooks/tests/tool-nudge.test.ts
 *
 * Feeds synthetic `input`/`output` objects through the exported handler — the
 * same pair `tool.execute.after` receives — and asserts both directions: the
 * shapes that must be nudged exactly once, and the legitimate bash calls that
 * must stay silent. The must-not-fire half is the load-bearing one: a nudge on
 * correct work teaches the model to ignore nudges.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import path from "node:path"
import handler, { NUDGE, NUDGE_CONTEXT, family, STATE_DIR, debugWithoutContext } from "../tool-nudge.ts"

const after = handler["tool.execute.after"]

let failures = 0
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = actual === expected
  if (!ok) failures++
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`)
  if (!ok) console.log(`        got=${JSON.stringify(actual)} want=${JSON.stringify(expected)}`)
}

// Unique per run: the cap lives in a file, so a rerun must not inherit it.
const SESSION = `t${process.pid}${Date.now()}`

// The cap files are real state under the runtime dir; leave none behind.
function cleanup(): void {
  for (const name of readdirSync(STATE_DIR)) {
    if (name.startsWith(SESSION)) rmSync(path.join(STATE_DIR, name))
  }
}

/** Run one synthetic bash call; return the output string the model would see. */
async function call(command: string, sessionID: string, tool = "bash", output = "line a\nline b"): Promise<string> {
  const io = { output }
  await after({ tool, sessionID, callID: "c1", args: { command } }, io)
  return io.output
}

const nudged = (text: string) => text.split(NUDGE).length - 1
const contextNudged = (text: string) => text.split(NUDGE_CONTEXT).length - 1

console.log("--- MUST nudge, exactly once ---")

{
  const out = await call("grep -r foo .", `${SESSION}-a`)
  check("grep -r: one appended line", nudged(out), 1)
  check("grep -r: appended verbatim", out, `line a\nline b\n${NUDGE}`)
}

{
  const out = await call("grep -rn 'TODO' src", `${SESSION}-b`)
  check("grep -rn: nudged", nudged(out), 1)
}

{
  const out = await call("find . -name '*.ts'", `${SESSION}-c`)
  check("find . -name: nudged", nudged(out), 1)
  check("find . -name: family is glob", family("find . -name '*.ts'"), "glob")
  check("find . -name without quotes: family is glob", family("find . -name foo"), "glob")
}

{
  const out = await call("grep -r 'foo$' .", `${SESSION}-d`)
  check("grep -r with an end-anchor: nudged ($ is not substitution)", nudged(out), 1)
}

// `cd <path> && <grep|find>` is the dominant recorded shape (15,061 of 115,489
// bash calls) and was silently unmatched before the chain rule.
{
  const out = await call("cd /data/projects/playground && grep -rn 'TODO' .", `${SESSION}-e`)
  check("cd && grep: nudged", nudged(out), 1)
  check("cd && grep: family is grep", family("cd /data/projects/playground && grep -rn 'TODO' ."), "grep")
}

{
  const out = await call("cd /home/spooky/src/X && find . -name '*.ts'", `${SESSION}-f`)
  check("cd && find: nudged", nudged(out), 1)
  check("cd && find: family is glob", family("cd /home/spooky/src/X && find . -name '*.ts'"), "glob")
}

for (const [name, command, expected] of [
  ["semicolon chain", "cd src; grep -r foo .", "grep"],
  ["quoted cd path", 'cd "my dir" && grep -r foo .', "grep"],
  ["two cd prefixes", "cd a && cd b && grep -r foo .", "grep"],
  ["trailing separator", "grep -r foo . ;", "grep"],
  ["flag before the pattern", "grep --color=auto -rn foo .", "grep"],
  ["flag after the recursive cluster", "grep -rn --color=auto foo .", "grep"],
  ["long recursive flag", "grep --recursive foo .", "grep"],
  ["multi-letter flag cluster", "grep -Ern foo src", "grep"],
  ["files-with-matches", "grep -rl foo .", "grep"],
  ["case-insensitive", "grep -ri foo .", "grep"],
  ["line numbers", "grep -rn foo .", "grep"],
] as const) {
  check(`family: ${name}`, family(command), expected)
}

console.log("--- MUST stay silent ---")

for (const [name, command] of [
  ["rg with a pipe", "rg foo | wc -l"],
  ["ls -R (glob is not a drop-in)", "ls -R"],
  ["git status", "git status"],
  ["bun test", "bun test"],
  ["bare rg", "rg foo"],
  ["grep piped", "grep -r foo . | head"],
  ["grep chained", "grep -r foo . && echo ok"],
  ["grep sequenced", "grep -r foo .; echo ok"],
  ["grep redirected", "grep -r foo . > out.txt"],
  ["grep with substitution", "grep -r foo $(pwd)"],
  ["grep non-recursive", "grep foo file.txt"],
  ["find with -type", "find . -name foo -type f"],
  ["find with -prune", "find . -name foo -prune"],
  ["find with -o", "find . -name foo -o -name bar"],
  ["find with -mtime", "find . -name foo -mtime -1"],
  ["find with -size", "find . -name foo -size +1M"],
  ["find with -not", "find . -name foo -not -path './node_modules/*'"],
  ["find with -maxdepth", "find . -name foo -maxdepth 1"],
  ["find with -type behind a cd", "cd src && find . -name foo -type f"],
  ["find with -delete", "find . -name '*.tmp' -delete"],
  ["find with -exec", "find . -name '*.ts' -exec wc -l {} +"],
  ["find on a subdir", "find src -name '*.ts'"],
  ["empty command", ""],
  // Chained shapes that must stay silent: the chain has a segment the dedicated
  // tool cannot express, so nudging would advise dropping work.
  ["grep then echo", "grep -r foo . && echo ok"],
  ["cd then echo mentioning grep", "cd src && echo grep -r foo ."],
  ["cd then grep then echo", "cd src && grep -r foo . && echo ok"],
  ["cd then rg", "cd src && rg foo"],
  ["cd then pipeline into grep", "cd src && cat log | grep -r foo"],
  ["cd then grep into a pipe", "cd src && grep -r foo . | head"],
  ["cd then redirected grep", "cd src && grep -r foo . > out.txt"],
  ["cd through a variable", "cd $HOME && grep -r foo ."],
  ["echo piped into grep", "echo hi | grep x"],
  ["grep without recursion", "grep -c foo log.txt"],
  // Semantics the grep tool does not reproduce: it reports matching lines, so a
  // files-without-match run and a count-only run are different work.
  ["grep files-without-match", "grep -rL foo ."],
  ["grep files-without-match behind a cd", "cd src && grep -rL 'TODO' ."],
  ["grep count-only", "grep -rc foo ."],
  ["grep count-only long form", "grep -r --count foo ."],
  ["grep inverted", "grep -rv foo ."],
  ["grep only-matching", "grep -ro 'foo[0-9]*' ."],
  ["flag-first grep without recursion", "grep --color=auto foo ."],
  ["grep inside a heredoc", "cat <<'EOF'\ngrep -r foo .\nEOF"],
  ["grep inside quotes", 'bash -c "grep -r foo ."'],
] as const) {
  // One session per case: the context announcement fires on a session's 25th shell
  // call, and a shared session would reach 25 part-way through this list and append
  // a line to a result this suite asserts is untouched.
  const out = await call(command, `${SESSION}-s-${name.replace(/\W+/g, "-")}`)
  check(`silent: ${name}`, out, "line a\nline b")
}

{
  const out = await call("grep -r foo .", `${SESSION}-tool`, "edit")
  check("silent: a non-bash tool with the same args", out, "line a\nline b")
}

{
  const io = { output: undefined as unknown }
  await after({ tool: "bash", sessionID: `${SESSION}-undef`, args: { command: "grep -r foo ." } }, io)
  check("silent: non-string output", io.output, undefined)
}

{
  const io = { output: "line a" }
  await after({ tool: "bash", args: { command: "grep -r foo ." } }, io)
  check("silent: no session id, so no cap possible", io.output, "line a")
}

console.log("--- retention: cap files are swept, not kept forever ---")

{
  const s = `${SESSION}-prune`
  mkdirSync(STATE_DIR, { recursive: true })
  const aged = path.join(STATE_DIR, `${SESSION}-aged.grep`)
  writeFileSync(aged, "")
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  utimesSync(aged, old, old)
  check("retention: a fresh call nudges", nudged(await call("grep -r foo .", s)), 1)
  check("retention: cap file older than the window is pruned", existsSync(aged), false)
  check("retention: the new cap file survives", existsSync(path.join(STATE_DIR, `${s}.grep`)), true)
}

// A session that runs past the old 12-hour sweep keeps its claim: the cap is
// still there when a nudge for the other family triggers the sweep.
{
  const s = `${SESSION}-long`
  const cap = path.join(STATE_DIR, `${s}.grep`)
  check("long session: first call nudges", nudged(await call("grep -r foo .", s)), 1)
  const thirteenHours = new Date(Date.now() - 13 * 60 * 60 * 1000)
  utimesSync(cap, thirteenHours, thirteenHours)
  check("long session: a nudge for the other family still fires", nudged(await call("find . -name '*.ts'", s)), 1)
  check("long session: a cap 13 hours old survives the sweep", existsSync(cap), true)
  check("long session: the grep family is still capped", nudged(await call("grep -rn bar .", s)), 0)
}

console.log("--- cap: per session, per family ---")

{
  const s = `${SESSION}-cap`
  check("first call nudges", nudged(await call("grep -r foo .", s)), 1)
  check("second identical call is capped", nudged(await call("grep -r foo .", s)), 0)
  check("a different grep shape is still capped", nudged(await call("grep -rn bar src", s)), 0)
  check("the other family is not capped", nudged(await call("find . -name '*.md'", s)), 1)
  check("and that family caps too", nudged(await call("find . -name '*.js'", s)), 0)
  check("a different session gets one again", nudged(await call("grep -r foo .", `${SESSION}-cap2`)), 1)
}

console.log("--- context-window announcement ---")

// `debug context` is in no injected document (measured 2026-11-27: 0 hits in
// AGENTS.md and in reference/TOOLS.md), so the tool result is the only channel that
// reaches the model. Two triggers, one line per session.
{
  check("a debug call for something else nudges", contextNudged(await call("mimo debug agent build", `${SESSION}-ctx-a`)), 1)
  check("the same session is not nudged twice", contextNudged(await call("mimo debug agent build", `${SESSION}-ctx-a`)), 0)
  check("debugWithoutContext: `mimo debug agent`", debugWithoutContext("mimo debug agent build"), true)
  check("debugWithoutContext: `mimo debug context`", debugWithoutContext("mimo debug context"), false)
  check("debugWithoutContext: a prefixed call", debugWithoutContext("cd /data/projects/playground && mimo debug context"), false)
  check("debugWithoutContext: unrelated", debugWithoutContext("mimo run hi"), false)
}

{
  const s = `${SESSION}-ctx-b`
  const hits: number[] = []
  for (let i = 1; i <= 30; i++) if (contextNudged(await call("echo hi", s)) > 0) hits.push(i)
  check("the 25th shell call nudges, once", hits.join(","), "25")
}

{
  const s = `${SESSION}-ctx-c`
  for (let i = 1; i <= 30; i++) await call("mimo debug context", s)
  check("the command itself never nudges", contextNudged(await call("mimo debug context", s)), 0)
}

{
  const s = `${SESSION}-ctx-d`
  const first = await call("grep -r foo .", s)
  check("the grep nudge is not shadowed", nudged(first), 1)
  check("and the context line is not on the same call", contextNudged(first), 0)
}

console.log(failures === 0 ? "\nVERDICT: all checks passed" : `\nVERDICT: ${failures} check(s) failed`)
cleanup()
process.exit(failures === 0 ? 0 : 1)