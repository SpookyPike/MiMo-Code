import z from "zod"
import { childProcessEnv } from "@/util/child-process-env"
import os from "os"
import { createWriteStream, existsSync, realpathSync } from "node:fs"
import type { Writable } from "node:stream"
import * as Tool from "./tool"
import path from "path"
import DESCRIPTION from "./bash.txt"
import GPT_DESCRIPTION from "./bash.gpt.txt"
import { Log, Token } from "../util"
import { Instance } from "../project/instance"
import { lazy } from "@/util/lazy"
import { Language, type Node } from "web-tree-sitter"

import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { fileURLToPath } from "url"
import { Flag } from "@/flag/flag"
import { Shell } from "@/shell/shell"

import { SessionCwd } from "./session-cwd"
import * as MergeConflict from "./merge-conflict-notice"
import { BashArity } from "@/permission/arity"
import * as Truncate from "./truncate"
import { Plugin } from "@/plugin"
import { Git } from "@/git"
import { Effect, Fiber, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import * as BashInteractive from "./bash-interactive"
import * as BashTokenEfficient from "./bash_token_efficient_pipeline"
import * as BashTokenEfficientHeuristic from "./bash_token_efficient_heuristic"

const MAX_METADATA_LENGTH = 30_000
/** Shared with `exec_command` (which routes into this tool) — see preview.ts. */
export const DEFAULT_MAX_OUTPUT_TOKENS = Truncate.DEFAULT_MAX_OUTPUT_TOKENS
export const MAX_OUTPUT_TOKENS_CEILING = Truncate.MAX_OUTPUT_TOKENS_CEILING
const DEFAULT_TIMEOUT = Flag.MIMOCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS || 2 * 60 * 1000
const PS = new Set(["powershell", "pwsh"])
// Delete targets under the OS temp dir are exempt from the forced-ask
// confirmation: scratch space is where an agent legitimately churns files, and
// nothing there is the user's durable work. The exemption is deliberately
// narrow — see `tmpOnlyDelete`, which grants it ONLY when every path argument
// of every delete command resolves, unambiguously, inside a temp root.
//
// macOS reports /tmp and /var as symlinks into /private, so containment must be
// checked on REALPATHS: a lexical check would reject the literal "/tmp/x" even
// though it lives inside the canonical os.tmpdir() jail. "/tmp" is listed
// alongside os.tmpdir() because on macOS they are DIFFERENT directories
// (/private/tmp vs /private/var/folders/...). Mirrors tool-script.ts's jail.
function tmpRoots() {
  return [os.tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"])]
}

function realpathBestEffort(p: string) {
  let cur = p
  let suffix = ""
  while (true) {
    try {
      return path.join(realpathSync.native(cur), suffix)
    } catch {
      suffix = suffix ? path.join(path.basename(cur), suffix) : path.basename(cur)
      const parent = path.dirname(cur)
      if (parent === cur) return p
      cur = parent
    }
  }
}

function insideTmp(resolved: string) {
  const abs = realpathBestEffort(resolved)
  return tmpRoots()
    .map(realpathBestEffort)
    .some((root) => abs !== root && abs.startsWith(root + path.sep))
}

const CWD = new Set(["cd", "push-location", "set-location"])
const FILES = new Set([
  ...CWD,
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "cat",
  // Leave PowerShell aliases out for now. Common ones like cat/cp/mv/rm/mkdir
  // already hit the entries above, and alias normalization should happen in one
  // place later so we do not risk double-prompting.
  "get-content",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "new-item",
  "rename-item",
])
const FLAGS = new Set(["-destination", "-literalpath", "-path"])
const SWITCHES = new Set(["-confirm", "-debug", "-force", "-nonewline", "-recurse", "-verbose", "-whatif"])

export function bashDescription(gpt = false) {
  const name = Shell.name(Shell.acceptable())
  const chaining =
    name === "powershell"
      ? "If the commands depend on each other and must run sequentially, avoid '&&' in this shell because Windows PowerShell 5.1 does not support it. Use PowerShell conditionals such as `cmd1; if ($?) { cmd2 }` when later commands must depend on earlier success."
      : "If the commands depend on each other and must run sequentially, use a single `bash` call with '&&' to chain them together (e.g., `git add . && git commit -m \"message\" && git push`). For instance, if one operation must complete before another starts (like mkdir before cp, or git add before git commit), run these operations sequentially in one command instead of assuming they will interleave correctly across calls."
  return (gpt ? GPT_DESCRIPTION : DESCRIPTION)
    .replaceAll("${directory}", Instance.directory)
    .replaceAll("${os}", process.platform)
    .replaceAll("${shell}", name)
    .replaceAll("${chaining}", chaining)
    .replaceAll("${maxTokens}", String(DEFAULT_MAX_OUTPUT_TOKENS))
}

// Irreversible file/directory removal commands. Names are matched
// case-insensitively for PowerShell; bash is case-sensitive.
const DELETE_COMMANDS = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  // Windows / PowerShell removal verbs and their common aliases. `remove-item`
  // is the canonical verb; `ri`, `rd`, `del`, `erase` are aliases.
  "del",
  "erase",
  "rd",
  "remove-item",
  "ri",
])

// git subcommands that destroy history, working tree state, or remote branches.
// Value is the set of tokens (flag or subcommand keyword) that must appear
// anywhere in the argv for the invocation to count as destructive. An empty
// set means the subcommand is destructive on its own.
const GIT_DESTRUCTIVE = new Map<string, Set<string>>([
  ["reset", new Set(["--hard"])],
  ["clean", new Set(["-f", "-ff", "-fd", "-fdx", "-df", "-dfx", "-fx", "--force"])],
  ["branch", new Set(["-D", "--delete"])],
  ["tag", new Set(["-d", "--delete"])],
  ["worktree", new Set(["remove"])],
  ["push", new Set(["--force", "-f"])],
  ["stash", new Set(["drop", "clear"])],
])

const Parameters = z.object({
  command: z.string().describe("The command to execute"),
  timeout: z.number().describe("Optional timeout in milliseconds").optional(),
  max_output_tokens: z
    .number()
    .int()
    .positive()
    .describe(
      `Maximum approximate tokens returned inline. Defaults to ${DEFAULT_MAX_OUTPUT_TOKENS}; a larger request is clamped to the ${MAX_OUTPUT_TOKENS_CEILING}-token hard ceiling. Full output is saved to tool storage when this limit is exceeded.`,
    )
    .optional(),
  workdir: z
    .string()
    .describe(
      `Working directory for the command.`,
    )
    .optional(),
  interactive: z
    .boolean()
    .describe(
      "Set to true when the command requires user interaction (password input, y/N confirmation, SSH key passphrase, etc). The terminal will be handed to the user for direct interaction.",
    )
    .optional(),
  description: z
    .string()
    .describe(
      "Clear, concise description of what this command does in 5-10 words. Examples:\nInput: ls\nOutput: Lists files in current directory\n\nInput: git status\nOutput: Shows working tree status\n\nInput: npm install\nOutput: Installs package dependencies\n\nInput: mkdir foo\nOutput: Creates directory 'foo'",
    ),
})

type Part = {
  type: string
  text: string
}

type Scan = {
  dirs: Set<string>
  patterns: Set<string>
  always: Set<string>
  deletes: Set<string>
}

type Chunk = {
  text: string
  size: number
}

export const log = Log.create({ service: "bash-tool" })

const resolveWasm = (asset: string) => {
  if (asset.startsWith("file://")) return fileURLToPath(asset)
  if (asset.startsWith("/") || /^[a-z]:/i.test(asset)) return asset
  const url = new URL(asset, import.meta.url)
  return fileURLToPath(url)
}

function parts(node: Node) {
  const out: Part[] = []
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)
    if (!child) continue
    if (child.type === "command_elements") {
      for (let j = 0; j < child.childCount; j++) {
        const item = child.child(j)
        if (!item || item.type === "command_argument_sep" || item.type === "redirection") continue
        out.push({ type: item.type, text: item.text })
      }
      continue
    }
    if (
      child.type !== "command_name" &&
      child.type !== "command_name_expr" &&
      child.type !== "word" &&
      child.type !== "string" &&
      child.type !== "raw_string" &&
      child.type !== "concatenation"
    ) {
      continue
    }
    out.push({ type: child.type, text: child.text })
  }
  return out
}

function source(node: Node) {
  return (node.parent?.type === "redirected_statement" ? node.parent.text : node.text).trim()
}

function commands(node: Node) {
  return node.descendantsOfType("command").filter((child): child is Node => Boolean(child))
}

// Returns true when `tokens` (the flat argv of a single command node) invokes
// an irreversible deletion — either a direct removal command (rm, remove-item,
// …) or a destructive git subcommand (git reset --hard, git clean -f, …).
// `ps` toggles PowerShell case-insensitive matching.
function isDelete(tokens: string[], ps: boolean) {
  if (tokens.length === 0) return false
  const head = ps ? tokens[0].toLowerCase() : tokens[0]
  if (DELETE_COMMANDS.has(head)) return true
  if (head === "git" && tokens.length >= 2) {
    const sub = tokens[1]
    const flags = GIT_DESTRUCTIVE.get(sub)
    if (!flags) return false
    if (flags.size === 0) return true
    return tokens.slice(2).some((tok) => flags.has(tok))
  }
  return false
}

function unquote(text: string) {
  if (text.length < 2) return text
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1)
  return text
}

function home(text: string) {
  if (text === "~") return os.homedir()
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.join(os.homedir(), text.slice(2))
  return text
}

function envValue(key: string) {
  if (process.platform !== "win32") return process.env[key]
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? process.env[name] : undefined
}

function auto(key: string, cwd: string, shell: string) {
  const name = key.toUpperCase()
  if (name === "HOME") return os.homedir()
  if (name === "PWD") return cwd
  if (name === "PSHOME") return path.dirname(shell)
}

function expand(text: string, cwd: string, shell: string) {
  const out = unquote(text)
    .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$(HOME|PWD|PSHOME)(?=$|[\\/])/gi, (_, key: string) => auto(key, cwd, shell) || "")
  return home(out)
}

function provider(text: string) {
  const match = text.match(/^([A-Za-z]+)::(.*)$/)
  if (match) {
    if (match[1].toLowerCase() !== "filesystem") return
    return match[2]
  }
  const prefix = text.match(/^([A-Za-z]+):(.*)$/)
  if (!prefix) return text
  if (prefix[1].length === 1) return text
  return
}

function dynamic(text: string, ps: boolean) {
  if (text.startsWith("(") || text.startsWith("@(")) return true
  if (text.includes("$(") || text.includes("${") || text.includes("`")) return true
  if (ps) return /\$(?!env:)/i.test(text)
  return text.includes("$")
}

function prefix(text: string) {
  const match = /[?*[]/.exec(text)
  if (!match) return text
  if (match.index === 0) return
  return text.slice(0, match.index)
}

function pathArgs(list: Part[], ps: boolean) {
  if (!ps) {
    return list
      .slice(1)
      .filter((item) => !item.text.startsWith("-") && !(list[0]?.text === "chmod" && item.text.startsWith("+")))
      .map((item) => item.text)
  }

  const out: string[] = []
  let want = false
  for (const item of list.slice(1)) {
    if (want) {
      out.push(item.text)
      want = false
      continue
    }
    if (item.type === "command_parameter") {
      const flag = item.text.toLowerCase()
      if (SWITCHES.has(flag)) continue
      want = FLAGS.has(flag)
      continue
    }
    out.push(item.text)
  }
  return out
}

function preview(text: string) {
  if (text.length <= MAX_METADATA_LENGTH) return text
  return "...\n\n" + text.slice(-MAX_METADATA_LENGTH)
}

/**
 * Shrink `head` so it cannot overlap `tail` inside `text`. A dense capture
 * (CJK, base64) fits the byte window yet blows the token budget, and a split
 * that leaves no gap would count the omitted middle as negative and print the
 * same bytes twice.
 */
function disjoint(text: string, head: string, tail: string) {
  return Truncate.headBytes(head, Math.max(0, Buffer.byteLength(text, "utf-8") - Buffer.byteLength(tail, "utf-8")))
}

/**
 * Write one chunk to the spill sink and wait for it when the stream reports
 * backpressure. `write()` returning false means the chunk was accepted but
 * queued; ignoring that lets a command that outruns the disk queue its entire
 * output in memory, so the bounded capture would buy nothing.
 *
 * A destroyed or failed sink is terminal: the promise REJECTS rather than
 * waiting for a drain that can never fire, so one bad write cannot hang the
 * whole tool. The listeners go on before `write()` because the stream may emit
 * during the call, and `write()` may throw synchronously on a dead stream.
 */
export function drainWrite(sink: Writable, chunk: Uint8Array) {
  return new Promise<void>((resolve, reject) => {
    if (sink.destroyed || sink.writableEnded) return reject(new Error("spill sink is closed"))
    let settled = false
    const settle = (error?: Error) => {
      if (settled) return
      settled = true
      sink.off("drain", onDrain)
      sink.off("error", onError)
      sink.off("close", onClose)
      if (error) reject(error)
      else resolve()
    }
    const onDrain = () => settle()
    const onError = (error: Error) => settle(error)
    const onClose = () => settle(new Error("spill sink closed"))
    sink.once("drain", onDrain)
    sink.once("error", onError)
    sink.once("close", onClose)
    try {
      if (sink.write(chunk)) settle()
    } catch (error) {
      settle(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

const parse = Effect.fn("BashTool.parse")(function* (command: string, ps: boolean) {
  const tree = yield* Effect.promise(() => parser().then((p) => (ps ? p.ps : p.bash).parse(command)))
  if (!tree) throw new Error("Failed to parse command")
  return tree.rootNode
})

const ask = Effect.fn("BashTool.ask")(function* (ctx: Tool.Context, scan: Scan) {
  if (scan.dirs.size > 0) {
    const globs = Array.from(scan.dirs).map((dir) => {
      if (process.platform === "win32") return AppFileSystem.normalizePathPattern(path.join(dir, "*"))
      return path.join(dir, "*")
    })
    yield* ctx.ask({
      permission: "external_directory",
      patterns: globs,
      always: globs,
      metadata: {},
    })
  }

  if (scan.patterns.size === 0) return
  yield* ctx.ask({
    permission: "bash",
    patterns: Array.from(scan.patterns),
    always: Array.from(scan.always),
    metadata: {},
  })
})

// Secondary confirmation for irreversible deletion commands. Uses its own
// permission type ("bash_delete"), which the Permission layer flags as
// forced-ask: no `allow` rule (not even a broad `"*": allow`) can silently
// pre-approve it — only an explicit `deny` blocks. `always` is empty because
// a persisted "allow all deletes" rule is exactly what forced-ask exists to
// prevent. The delete UI shows the full command, so this ask FULLY replaces
// the regular bash/external_directory prompts when it fires (see the caller
// below) — deletion is authorized in a single, unambiguous confirmation.
const askDelete = Effect.fn("BashTool.askDelete")(function* (ctx: Tool.Context, scan: Scan, command: string) {
  const patterns = Array.from(scan.deletes)
  yield* ctx.ask({
    permission: "bash_delete",
    patterns,
    always: [],
    metadata: { command, deletes: patterns },
  })
})

function cmd(shell: string, name: string, command: string, cwd: string, env: NodeJS.ProcessEnv) {
  if (process.platform === "win32" && PS.has(name)) {
    const prefixed = `${Shell.POWERSHELL_UTF8_PREFIX}${command}`
    return ChildProcess.make(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", prefixed], {
      cwd,
      env,
      stdin: "ignore",
      detached: false,
    })
  }

  const finalCommand =
    process.platform === "win32" && name === "cmd" ? `${Shell.CMD_UTF8_PREFIX}${command}` : command

  return ChildProcess.make(finalCommand, [], {
    shell,
    cwd,
    env,
    stdin: "ignore",
    detached: process.platform !== "win32",
  })
}

const parser = lazy(async () => {
  const { Parser } = await import("web-tree-sitter")
  const { default: treeWasm } = await import("web-tree-sitter/tree-sitter.wasm" as string, {
    with: { type: "wasm" },
  })
  const treePath = resolveWasm(treeWasm)
  await Parser.init({
    locateFile() {
      return treePath
    },
  })
  const { default: bashWasm } = await import("tree-sitter-bash/tree-sitter-bash.wasm" as string, {
    with: { type: "wasm" },
  })
  const { default: psWasm } = await import("tree-sitter-powershell/tree-sitter-powershell.wasm" as string, {
    with: { type: "wasm" },
  })
  const bashPath = resolveWasm(bashWasm)
  const psPath = resolveWasm(psWasm)
  const [bashLanguage, psLanguage] = await Promise.all([Language.load(bashPath), Language.load(psPath)])
  const bash = new Parser()
  bash.setLanguage(bashLanguage)
  const ps = new Parser()
  ps.setLanguage(psLanguage)
  return { bash, ps }
})

// TODO: we may wanna rename this tool so it works better on other shells
export const BashTool = Tool.define(
  "bash",
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner
    const fs = yield* AppFileSystem.Service
    const trunc = yield* Truncate.Service
    const plugin = yield* Plugin.Service
    const gitSvc = yield* Git.Service

    // Layer-2 floor for git authorship: an agent may create a worktree/clone or
    // commit in an ad-hoc dir via this bash tool, bypassing Worktree.setup()'s
    // per-worktree local-config fix. Propagate the project repo's own identity so
    // those commits are attributed the same way a commit in the project repo is.
    //
    // Behavioral contract of this floor and its cache:
    //   - It only ever PROPAGATES an identity the repo itself already resolves.
    //     It never invents one: when the repo has no identity — or there is no
    //     repo at all — nothing is injected and git resolves authorship itself
    //     (config, then `EMAIL`, then its own `user@hostname` autodetect, then
    //     its own error). A hardcoded substitute would misattribute the commit
    //     AND pre-empt resolution paths `git config` cannot see.
    //   - It is delivered as GIT_AUTHOR_*/GIT_COMMITTER_* ENV, and git gives env
    //     vars precedence OVER `user.name`/`user.email` config — including the
    //     config of some OTHER repo the command happens to run in. That is
    //     exactly why an unresolved field must inject nothing rather than a
    //     placeholder: a placeholder would outrank that repo's correct config.
    //   - Because the resolved value is memoized per worktree path for the
    //     lifetime of the process, a `git config user.name ...` performed
    //     mid-session is NOT picked up until the process restarts.
    //   - Operator-set GIT_AUTHOR_*/GIT_COMMITTER_* still win: shellEnv only
    //     fills the vars that are absent from the child environment baseline (see below).
    //
    // resolveGitIdentity and gitIdentityCache live in this outer setup block,
    // not inside shellEnv, precisely so the cache persists across every bash
    // invocation instead of being rebuilt (and re-spawning two `git config`
    // subprocesses) on each call.
    const gitIdentityCache = new Map<string, { name?: string; email?: string }>()
    const resolveGitIdentity = Effect.fn("BashTool.resolveGitIdentity")(function* () {
      const worktree = Instance.worktree
      const cached = gitIdentityCache.get(worktree)
      if (cached) return cached
      // Non-git projects set worktree to "/". There is no project repo whose
      // identity we could propagate, and whatever repo a git command does run in
      // has its own config — which injected env would override. Inject nothing.
      if (worktree === "/") {
        const none: { name?: string; email?: string } = {}
        gitIdentityCache.set(worktree, none)
        return none
      }
      const name = (yield* gitSvc.run(["config", "user.name"], { cwd: worktree })).text().trim()
      const email = (yield* gitSvc.run(["config", "user.email"], { cwd: worktree })).text().trim()
      if (!name || !email)
        log.warn("git identity not fully resolved from repo config; leaving authorship to git", {
          worktree,
          name: name ? "resolved" : "unset",
          email: email ? "resolved" : "unset",
        })
      const identity = { ...(name ? { name } : {}), ...(email ? { email } : {}) }
      gitIdentityCache.set(worktree, identity)
      return identity
    })

    const cygpath = Effect.fn("BashTool.cygpath")(function* (shell: string, text: string) {
      const lines = yield* spawner
        .lines(ChildProcess.make(shell, ["-lc", 'cygpath -w -- "$1"', "_", text]))
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      const file = lines[0]?.trim()
      if (!file) return
      return AppFileSystem.normalizePath(file)
    })

    const resolvePath = Effect.fn("BashTool.resolvePath")(function* (text: string, root: string, shell: string) {
      if (process.platform === "win32") {
        if (Shell.posix(shell) && text.startsWith("/") && AppFileSystem.windowsPath(text) === text) {
          const file = yield* cygpath(shell, text)
          if (file) return file
        }
        return AppFileSystem.normalizePath(path.resolve(root, AppFileSystem.windowsPath(text)))
      }
      return path.resolve(root, text)
    })

    const argPath = Effect.fn("BashTool.argPath")(function* (arg: string, cwd: string, ps: boolean, shell: string) {
      const text = ps ? expand(arg, cwd, shell) : home(unquote(arg))
      const file = text && prefix(text)
      if (!file || dynamic(file, ps)) return
      const next = ps ? provider(file) : file
      if (!next) return
      return yield* resolvePath(next, cwd, shell)
    })

    // Whether EVERY delete in this command line is a plain removal confined to a
    // temp root — the one case where the forced-ask confirmation is skipped.
    //
    // Fails closed on purpose, in four ways. Any single miss means "ask":
    //   1. Only DELETE_COMMANDS qualify. Destructive git subcommands
    //      (reset --hard, push --force, stash drop, …) act on repository state,
    //      not on a path in tmp, so they can never earn the exemption.
    //   2. A delete with no path arguments cannot be shown to be tmp-scoped.
    //   3. An argument `argPath` declines to resolve — a glob, a `$VAR`, a `$(…)`
    //      substitution (see `dynamic`) — is UNKNOWN, and unknown is not tmp.
    //      This is the load-bearing case: `rm -rf $BUILD_DIR/*` must still ask.
    //   4. A resolved path outside a temp root, including a root itself
    //      (`insideTmp` requires a strict descendant, so `rm -rf /tmp` asks).
    //   5. A path inside the PROJECT, even when the project itself lives under a
    //      temp root (a real configuration — the test fixtures do exactly this).
    //      Scratch space earns the exemption because it holds no durable work;
    //      a checkout's own files are durable wherever they happen to sit.
    const tmpOnlyDelete = Effect.fn("BashTool.tmpOnlyDelete")(function* (
      root: Node,
      cwd: string,
      ps: boolean,
      shell: string,
    ) {
      for (const node of commands(root)) {
        const command = parts(node)
        const tokens = command.map((item) => item.text)
        if (!isDelete(tokens, ps)) continue
        const head = ps ? tokens[0]?.toLowerCase() : tokens[0]
        if (!head || !DELETE_COMMANDS.has(head)) return false
        const args = pathArgs(command, ps)
        if (args.length === 0) return false
        for (const arg of args) {
          const resolved = yield* argPath(arg, cwd, ps, shell)
          if (!resolved || !insideTmp(resolved) || Instance.containsPath(resolved)) return false
        }
      }
      return true
    })

    const collect = Effect.fn("BashTool.collect")(function* (root: Node, cwd: string, ps: boolean, shell: string) {
      const scan: Scan = {
        dirs: new Set<string>(),
        patterns: new Set<string>(),
        always: new Set<string>(),
        deletes: new Set<string>(),
      }

      for (const node of commands(root)) {
        const command = parts(node)
        const tokens = command.map((item) => item.text)
        const cmd = ps ? tokens[0]?.toLowerCase() : tokens[0]

        if (cmd && FILES.has(cmd)) {
          for (const arg of pathArgs(command, ps)) {
            const resolved = yield* argPath(arg, cwd, ps, shell)
            log.info("resolved path", { arg, resolved })
            if (!resolved || Instance.containsPath(resolved)) continue
            const dir = (yield* fs.isDir(resolved)) ? resolved : path.dirname(resolved)
            scan.dirs.add(dir)
          }
        }

        if (tokens.length && (!cmd || !CWD.has(cmd))) {
          scan.patterns.add(source(node))
          scan.always.add(BashArity.prefix(tokens).join(" ") + " *")
        }

        if (isDelete(tokens, ps)) scan.deletes.add(source(node))
      }

      return scan
    })

    const shellEnv = Effect.fn("BashTool.shellEnv")(function* (ctx: Tool.Context, cwd: string) {
      const extra = yield* plugin.trigger(
        "shell.env",
        { cwd, sessionID: ctx.sessionID, callID: ctx.callID },
        { env: {} },
      )
      const identity = yield* resolveGitIdentity()
      const inherited = childProcessEnv()
      // Only fill vars the operator hasn't already set, so an explicit
      // GIT_AUTHOR_* in the environment still wins over our floor — and only
      // fields the repo itself resolved, so an unresolved field is left for git.
      const gitFloor: Record<string, string> = {}
      if (identity.name && !inherited["GIT_AUTHOR_NAME"]) gitFloor["GIT_AUTHOR_NAME"] = identity.name
      if (identity.email && !inherited["GIT_AUTHOR_EMAIL"]) gitFloor["GIT_AUTHOR_EMAIL"] = identity.email
      if (identity.name && !inherited["GIT_COMMITTER_NAME"]) gitFloor["GIT_COMMITTER_NAME"] = identity.name
      if (identity.email && !inherited["GIT_COMMITTER_EMAIL"]) gitFloor["GIT_COMMITTER_EMAIL"] = identity.email
      // childProcessEnv: this env goes to agent-authored commands.
      return {
        ...inherited,
        // Python ignores the console code page when stdout is a pipe and falls
        // back to the ANSI code page (GBK on zh-CN), producing mojibake. Force
        // UTF-8 for child Python processes on Windows.
        ...(process.platform === "win32" ? { PYTHONIOENCODING: "utf-8" } : {}),
        // Git authorship floor. Placed after process.env so the spread order
        // reads naturally, but it can never clobber an operator value: gitFloor
        // only ever holds keys that were absent from the child baseline. A plugin's
        // extra.env comes last and so can still override the floor.
        ...gitFloor,
        ...extra.env,
      }
    })

    const run = Effect.fn("BashTool.run")(function* (
      input: {
        shell: string
        name: string
        command: string
        cwd: string
        env: NodeJS.ProcessEnv
        timeout: number
        maxOutputTokens: number
        description: string
      },
      ctx: Tool.Context,
    ) {
      const bytes = input.maxOutputTokens * 4
      const keep = bytes * 2
      let first = ""
      let last = ""
      const list: Chunk[] = []
      let used = 0
      let total = 0
      let file = ""
      let sink: ReturnType<typeof createWriteStream> | undefined
      let cut = false
      let expired = false
      let aborted = false
      // Raw bytes not yet written to the spill file. Bounded by the byte window,
      // or — when the window never overflows — by the whole output.
      const pending: Uint8Array[] = []
      let pendingBytes = 0
      const spillPending = () =>
        trunc.write(Buffer.concat(pending), { tool: "bash", sessionID: ctx.sessionID, messageID: ctx.messageID, callID: ctx.callID }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              storageDown = true
              log.warn("bash spill unavailable", { error: error.message })
              return ""
            }),
          ),
        )
      // Set when the spill sink dies. Terminal for the spill only: later chunks
      // stop writing, the result keeps its locator and says the file is short.
      let spillError: string | undefined
      // Set when the spool itself is unavailable (no durable storage). The result
      // then keeps a larger inline preview instead of a locator: the whole
      // captured window, fitted to the hard ceiling rather than the caller's
      // budget, because nothing else survives.
      let storageDown = false

      yield* ctx.metadata({
        metadata: {
          output: "",
          description: input.description,
        },
      })

      const code: number | null = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(cmd(input.shell, input.name, input.command, input.cwd, input.env))

          // The spill file is the recovery path for the command's RAW output, so
          // it is fed from the undecoded byte stream: Stream.decodeText replaces
          // an invalid UTF-8 sequence with U+FFFD, and a file written from that
          // text would not match the bytes the command actually produced. The
          // model-facing preview below still reads the decoded text.
          const writeSpill = (chunk: Uint8Array) =>
            Effect.gen(function* () {
              if (sink) {
                if (spillError) return
                yield* Effect.tryPromise({
                  try: () => drainWrite(sink!, chunk),
                  catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
                }).pipe(Effect.catch((message) => Effect.sync(() => (spillError ??= message))))
                return
              }
              pending.push(chunk)
              pendingBytes += chunk.byteLength
              if (pendingBytes <= bytes) return
              file = yield* spillPending()
              pending.length = 0
              cut = true
              if (!file) return
              sink = createWriteStream(file, { flags: "a" })
              // Terminal for the spill: record the failure so later chunks stop
              // writing and the result can report a short archive. Without a
              // listener here an 'error' event between writes crashes the process.
              sink.on("error", (error: Error) => {
                spillError ??= error.message
              })
              yield* ctx.metadata({
                metadata: {
                  output: last,
                  description: input.description,
                },
              })
            })

          const output = yield* Effect.forkScoped(
            Stream.runForEach(handle.all.pipe(Stream.tap(writeSpill), Stream.decodeText), (chunk) => {
              const size = Buffer.byteLength(chunk, "utf-8")
              total += size
              if (Buffer.byteLength(first, "utf-8") < Math.floor(bytes / 2)) {
                first = Truncate.headBytes(first + chunk, Math.floor(bytes / 2))
              }
              list.push({ text: chunk, size })
              used += size
              while (used > keep && list.length > 1) {
                const item = list.shift()
                if (!item) break
                used -= item.size
                cut = true
              }

              last = preview(last + chunk)

              return ctx.metadata({
                metadata: {
                  output: last,
                  description: input.description,
                },
              })
            }),
          )

          const abort = Effect.callback<void>((resume) => {
            if (ctx.abort.aborted) return resume(Effect.void)
            const handler = () => resume(Effect.void)
            ctx.abort.addEventListener("abort", handler, { once: true })
            return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
          })

          const timeout = Effect.sleep(`${input.timeout + 100} millis`)

          const exit = yield* Effect.raceAll([
            handle.exitCode.pipe(Effect.map((code) => ({ kind: "exit" as const, code }))),
            abort.pipe(Effect.map(() => ({ kind: "abort" as const, code: null }))),
            timeout.pipe(Effect.map(() => ({ kind: "timeout" as const, code: null }))),
          ])

          if (exit.kind === "abort") {
            aborted = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
          }
          if (exit.kind === "timeout") {
            expired = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
          }

          if (exit.kind === "exit") yield* Fiber.join(output)
          return exit.kind === "exit" ? exit.code : null
        }),
      ).pipe(Effect.orDie)

      if (sink) {
        const stream = sink
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              if (stream.destroyed || stream.writableEnded) return resolve()
              stream.once("close", () => resolve())
              stream.once("error", () => resolve())
              try {
                stream.end(() => resolve())
              } catch {
                resolve()
              }
            }),
        )
      }

      const meta: string[] = []
      if (expired) {
        meta.push(
          `bash tool terminated command after exceeding timeout ${input.timeout} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.`,
        )
      }
      if (aborted) meta.push("User aborted the command")
      if (spillError) meta.push(`spill file ${file} is incomplete: ${spillError}`)
      if (storageDown) meta.push("the full output could not be retained on disk; this preview is the only copy")
      const raw = list.map((item) => item.text).join("")
      const end = Truncate.tailBytes(raw, bytes)
      if (end.cut) cut = true
      // The byte window did not overflow, so every raw chunk is still buffered:
      // spill the bytes, not the decoded text (an invalid sequence decodes
      // longer than it was, which can trip this bound on its own).
      if (!file && end.cut) {
        file = yield* spillPending()
      }

      // Token-efficient post-cleanse: RTK-style ANSI strip / progress fold /
      // secret redact / long-line elide. Only applied when no tool storage is
      // involved — once the output spills to a truncation file, the on-disk
      // archive stays raw and cleaning is skipped to keep the inline preview
      // consistent with the archive.
      const cleaned =
        !file && Flag.MIMOCODE_EXPERIMENTAL_TOKEN_EFFICIENCY
          ? BashTokenEfficient.clean(end.text, { command: input.command })
          : null
      if (cleaned && cleaned.bytesOut < cleaned.bytesIn) {
        log.info("bash output cleaned", {
          bytesIn: cleaned.bytesIn,
          bytesOut: cleaned.bytesOut,
          saved: cleaned.bytesIn - cleaned.bytesOut,
        })
      }

      // Heuristic (shape-based) pipeline runs AFTER the common pipeline and
      // only when both flags are on. Same never-worse contract — a shape that
      // doesn't shrink the bytes is discarded.
      const heuristic =
        !file &&
        Flag.MIMOCODE_EXPERIMENTAL_TOKEN_EFFICIENCY &&
        Flag.MIMOCODE_EXPERIMENTAL_TOKEN_EFFICIENCY_HEURISTIC
          ? BashTokenEfficientHeuristic.cleanHeuristic(cleaned?.text ?? end.text, { command: input.command })
          : null
      if (heuristic && heuristic.bytesOut < heuristic.bytesIn) {
        log.info("bash output heuristic cleaned", {
          shape: heuristic.shape,
          bytesIn: heuristic.bytesIn,
          bytesOut: heuristic.bytesOut,
          saved: heuristic.bytesIn - heuristic.bytesOut,
        })
      }

      const body = heuristic?.text ?? cleaned?.text ?? end.text

      const suffix = Truncate.tailBytes(raw, Math.max(0, bytes - Buffer.byteLength(first, "utf-8"))).text
      // Shrink the head, not the tail: the tail carries the failure at the end
      // of the output, which is what the model needs.
      const head = disjoint(raw, first, suffix)

      // Conflict-ownership affordance. When this command left git mid-merge with
      // unmerged paths, the result itself carries the rule (the conflict belongs
      // to the branch's owner) and the two literal commands that follow it —
      // because the model reads a tool result before its next tool call, and does
      // not re-read a system prompt assembled requests ago. Appended after command
      // output and never blocking; a tool-storage pointer may follow it so a
      // truncated result always ends with the address of its complete output.
      const annotation = yield* MergeConflict.annotate({
        git: gitSvc,
        cwd: input.cwd,
        command: input.command,
        output: body,
      })

      // Final rendering: head, tail, omission marker, metadata, the conflict
      // notice and the recovery locator are all fitted to the same estimated
      // token budget. The byte capture above is only the streaming bound.
      const extras = () => {
        let text = ""
        if (meta.length > 0) {
          text += "\n\n<bash_metadata>\n" + meta.join("\n") + "\n</bash_metadata>"
        }
        text += annotation
        if (cut && file) text += `\n\nFull output saved to: ${file}`
        return text
      }
      const render = (h: string, t: string) => {
        let text: string
        if (cut && file) {
          // Count only while the complete output is still in the bounded capture.
          if (used === total) {
            const removed = raw.slice(h.length, raw.length - t.length)
            text = `Warning: truncated output (original token count: ${Token.estimate(raw)})\n\n${h}\n…${Token.estimate(removed)} tokens truncated…\n${t}`
          } else {
            text = `Warning: truncated output\n\n${h}\n…output truncated…\n${t}`
          }
        } else {
          text = body || "(no output)"
        }
        return text + extras()
      }
      // One rule for both ways the result can exceed the budget: a byte bound is
      // not a token bound (CJK, base64 and dense symbol runs cost more tokens per
      // byte than ASCII prose, so a capture inside the byte window can still blow
      // the budget), and the timeout note, the exit status or the conflict notice
      // can push an otherwise-fitting body over it. The fit below cannot shrink
      // those, so spill the raw bytes and truncate the body instead of returning
      // an over-budget result with no locator. An empty body has nothing to
      // recover and keeps its plain rendering.
      if (!(cut && file) && body && Token.estimate(render("", "")) > input.maxOutputTokens) {
        file = yield* spillPending()
        cut = true
      }
      // The captured window is the only surviving copy when the spool is down,
      // so hand it over whole (up to the hard ceiling) instead of trimming it to
      // a budget the caller would have backed with a file.
      const budget = storageDown ? MAX_OUTPUT_TOKENS_CEILING : input.maxOutputTokens
      const output = Truncate.fitTokenBudget(budget, head, suffix, render).output

      // Seal before returning: the preview below is only honest if the original
      // it points at is already complete, hashed and (for a successful command)
      // pinned past the spool's retention window.
      const sealed = cut && file ? yield* trunc.seal(file, {
        tool: "bash",
        sessionID: ctx.sessionID,
        messageID: ctx.messageID,
        callID: ctx.callID,
        exit: code,
      }) : undefined
      if (cut && file && code === 0) {
        yield* trunc
          .pin(file, `session:${ctx.sessionID} message:${ctx.messageID}`)
          .pipe(Effect.catch(() => Effect.void))
      }

      return {
        title: input.description,
        metadata: {
          output: last || preview(output),
          exit: code,
          description: input.description,
          truncated: cut,
          ...(cut && file ? { outputPath: file } : {}),
          ...(sealed ? { outputBytes: sealed.bytes, outputSha256: sealed.sha256 } : {}),
        },
        output,
      }
    })

    return () =>
      Effect.sync(() => {
        const shell = Shell.acceptable()
        const name = Shell.name(shell)
        log.info("bash tool using shell", { shell })

        return {
          description: bashDescription(),
          parameters: Parameters,
          execute: (params: z.infer<typeof Parameters>, ctx: Tool.Context) =>
            Effect.gen(function* () {
              const effectiveCwd = SessionCwd.get(ctx.sessionID)
              const cwd = params.workdir
                ? yield* resolvePath(params.workdir, effectiveCwd, shell)
                : effectiveCwd
              if (params.timeout !== undefined && params.timeout < 0) {
                throw new Error(`Invalid timeout value: ${params.timeout}. Timeout must be a positive number.`)
              }
              const timeout = params.timeout ?? DEFAULT_TIMEOUT
              // One ceiling for every caller: a direct `bash` call and a nested
              // `exec_command` alias both arrive here, so the clamp cannot be
              // bypassed by asking a different tool for more.
              const maxOutputTokens = Math.min(
                params.max_output_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
                MAX_OUTPUT_TOKENS_CEILING,
              )
              const ps = PS.has(name)
              const root = yield* parse(params.command, ps)
              const scan = yield* collect(root, cwd, ps, shell)
              if (!Instance.containsPath(cwd)) scan.dirs.add(cwd)
              // Delete-containing commands normally use askDelete alone — the
              // delete UI shows the full command, so another bash prompt would
              // duplicate the confirmation. Auto-approved deletes still pass
              // through askDelete so an explicit `bash_delete: deny` wins, then
              // fall back to the regular ask so `bash: deny` wins too.
              // `tmpOnlyDelete` trusts one whose every target is provably inside
              // a temp root; scratch space holds no durable user work, and that
              // check fails closed on anything it cannot resolve.
              // Instance-scoped, NOT a process-global: one server process serves
              // many directories with independent permission state, so a global
              // carrier would let a permissive directory silently auto-approve
              // deletes in a strict one. Absent accessor ⇒ not exempt (ask).
              const autoApproveDelete =
                scan.deletes.size > 0 && ctx.autoApproveDelete ? yield* ctx.autoApproveDelete() : false
              const skipDeleteAsk = scan.deletes.size === 0 || (yield* tmpOnlyDelete(root, cwd, ps, shell))
              if (!skipDeleteAsk) {
                yield* askDelete(ctx, scan, params.command)
                if (autoApproveDelete) yield* ask(ctx, scan)
              } else {
                yield* ask(ctx, scan)
              }

              // Interactive mode: hand terminal to user for direct interaction
              if (params.interactive) {
                const env = yield* shellEnv(ctx, cwd)
                yield* ctx.metadata({
                  metadata: {
                    output: "(waiting for user interaction...)",
                    description: params.description,
                  },
                })
                const interactiveResult = yield* Effect.tryPromise(() =>
                  BashInteractive.request({
                    sessionID: ctx.sessionID,
                    messageID: ctx.messageID,
                    callID: ctx.callID,
                    command: params.command,
                    cwd,
                    env: env as Record<string, string>,
                    description: params.description,
                  }),
                ).pipe(Effect.orDie)
                // The user saw the whole session in their terminal; the model
                // gets the same bounded rendering as a non-interactive result,
                // with the complete text spilled to tool storage.
                const raw =
                  interactiveResult.output ||
                  `(interactive command completed with exit code ${interactiveResult.exitCode})`
                let interactiveOutput = raw
                let interactivePath: string | undefined
                if (Token.estimate(raw) > maxOutputTokens) {
                  interactivePath = yield* trunc
                    .write(raw, {
                      tool: "bash",
                      sessionID: ctx.sessionID,
                      messageID: ctx.messageID,
                      callID: ctx.callID,
                      exit: interactiveResult.exitCode,
                    })
                    .pipe(Effect.catch(() => Effect.succeed(undefined)))
                  if (interactivePath) {
                    yield* trunc
                      .pin(interactivePath, `session:${ctx.sessionID} message:${ctx.messageID}`)
                      .pipe(Effect.catch(() => Effect.void))
                  }
                  const suffix = Truncate.tailBytes(raw, maxOutputTokens * 2).text
                  // No retained copy: the text is the only survivor, so hand over
                  // as much as the hard ceiling allows — never the whole session,
                  // which is what the budget exists to bound.
                  if (!interactivePath) {
                    interactiveOutput = Truncate.fitTokenBudget(
                      MAX_OUTPUT_TOKENS_CEILING,
                      disjoint(raw, raw, suffix),
                      suffix,
                      (h, t) => `${h}\n…output truncated (the full output could not be retained)…\n${t}`,
                    ).output
                  } else {
                    interactiveOutput = Truncate.fitTokenBudget(
                      maxOutputTokens,
                      disjoint(raw, raw, suffix),
                      suffix,
                      (h, t) =>
                        `Warning: truncated output (original token count: ${Token.estimate(raw)})\n\n${h}\n…output truncated…\n${t}\n\nFull output saved to: ${interactivePath}`,
                    ).output
                  }
                }
                return {
                  title: params.description,
                  metadata: {
                    output: interactivePath
                      ? preview(interactiveOutput)
                      : interactiveResult.output || "(interactive command completed)",
                    exit: interactiveResult.exitCode,
                    description: params.description,
                    truncated: interactiveOutput !== raw,
                    ...(interactivePath ? { outputPath: interactivePath } : {}),
                  },
                  output: interactiveOutput,
                }
              }

              return yield* run(
                {
                  shell,
                  name,
                  command: params.command,
                  cwd,
                  env: yield* shellEnv(ctx, cwd),
                  timeout,
                  maxOutputTokens,
                  description: params.description,
                },
                ctx,
              )
            }),
        }
      })
  }),
)
