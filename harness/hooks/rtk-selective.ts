import { execFile } from "node:child_process"
import { access } from "node:fs/promises"
import { constants } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)
const runner = join(homedir(), ".local/bin/mimo-check")

// The helper rewrites test runners, typecheckers, linters and git status/log,
// and returns every other command unchanged. Matching them here first keeps its
// ~33 ms spawn off the common path (git diff, rg, python, squeue) without
// changing which commands get rewritten. `git log` carries its own exclusions
// (`-p`, `--stat`, `--oneline`, `--pretty`, ...) and `ruff format` needs
// `--check`, because the helper refuses those forms.
const rewritable =
  /(?:^|[\s/])(?:pytest|ctest|mypy)(?=\s|$)|(?:^|[\s/])(?:cargo|go)\s+test(?=\s|$)|(?:^|[\s/])vitest\s+run(?=\s|$)|(?:^|[\s/])python3?\s+-m\s+pytest(?=\s|$)|(?:^|[\s/])(?:tsc|tsgo)\b(?=.*--noEmit)|(?:^|[\s/])ruff\s+check(?=\s|$)|(?:^|[\s/])ruff\s+format(?=\s)(?=[^\n]*--check)|(?:^|[\s/])git\s+status(?=\s|$)|(?:^|[\s/])git\s+log(?=\s|$)(?!.*(?:^|\s)(?:-p|-u|--patch|--stat|--numstat|--raw|--name-only|--name-status|--oneline)(?=\s|$))(?!.*--pretty)|(?:^|[\s/])bun\s+test(?=\s|$)/

// The helper refuses the same flags, so the prefilter skips them too instead of
// paying for a spawn that would return the command unchanged: watch/fix modes,
// verbose tracers and every machine-readable output form.
const rejected =
  /(?:^|\s)(?:--watch|-w|--fix|--fix-only|--write|--pdb|--trace|--verbose|-v|-vv|-vvv|--full-trace|--json|--xml|--csv|--sarif|--porcelain|-z)(?=\s|$)|--(?:porcelain|output-format|reporter|format|pretty)=|--tb=long/

export function prefilter(command: string) {
  return !rejected.test(command) && rewritable.test(command)
}

// No SDK dependency and no permission overrides. The helper rewrites only
// literal, allowlisted verbose test commands. Compound shell commands, source,
// review diffs and machine-readable output retain their original execution.
export default {
  "tool.execute.before": async (
    input: { tool: string },
    output: { args?: { command?: unknown }; cancel?: boolean },
  ) => {
    if (process.env.MIMOCODE_RTK === "0" || output.cancel) return
    if (input.tool !== "bash" && input.tool !== "shell") return
    const command = output.args?.command
    if (typeof command !== "string" || !command) return
    if (!prefilter(command)) return
    try {
      await access(runner, constants.X_OK)
      const result = await execute(runner, ["--rewrite", command], {
        timeout: 1500,
        maxBuffer: 64 * 1024,
        encoding: "utf8",
      })
      const rewritten = result.stdout.trimEnd()
      if (rewritten && rewritten !== command && output.args) {
        output.args.command = rewritten
      }
    } catch {
      // A missing helper or rewrite failure leaves the original command intact.
    }
  },
}
