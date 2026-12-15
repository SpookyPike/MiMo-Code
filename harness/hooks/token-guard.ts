import { statSync } from "node:fs"
import { extname, isAbsolute } from "node:path"

// Deterministic, model-free guard against accidental full reads of large source files.
// It never deletes or summarizes source content. It rejects an inefficient unbounded
// source read so the agent can switch to LSP/Serena/ast-grep-outline or a bounded range.
//
// MiMoCode 0.1.11 note:
// Do NOT register a "tool.definition" file hook here. MiMoCode snapshots file-hook
// outputs with structuredClone() before invocation, and tool.definition output may
// contain non-cloneable objects, causing:
//   "The object can not be cloned."
//
// The actual protection remains in "tool.execute.before".
//
// Overrides:
//   MIMOCODE_TOKEN_GUARD=0
//       Disable the guard for the whole MiMo process.
//   MIMOCODE_TOKEN_GUARD_MAX_BYTES=<positive integer>
//       Full reads are allowed below this file size. Default: 32768 (32 KiB).
//   MIMOCODE_TOKEN_GUARD_MAX_LINES=<positive integer>
//       Explicit bounded reads up to this many lines are allowed. Default: 400.

const SOURCE_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx",
  ".cs",
  ".go",
  ".java",
  ".js", ".jsx", ".mjs", ".cjs",
  ".kt", ".kts",
  ".php",
  ".py", ".pyi",
  ".rb",
  ".rs",
  ".scala",
  ".swift",
  ".ts", ".tsx", ".mts", ".cts",
  ".vue", ".svelte",
])

function positiveInt(name, fallback) {
  const raw = process.env[name]
  if (!raw) return fallback

  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

const MAX_BYTES = positiveInt(
  "MIMOCODE_TOKEN_GUARD_MAX_BYTES",
  32 * 1024,
)

const MAX_LINES = positiveInt(
  "MIMOCODE_TOKEN_GUARD_MAX_LINES",
  400,
)

export default {
  "tool.execute.before": async (input, output) => {
    if (process.env.MIMOCODE_TOKEN_GUARD === "0") return
    if (input.tool !== "read") return

    const args = output.args ?? {}
    const filePath = args.file_path ?? args.filePath

    if (typeof filePath !== "string") return
    if (!isAbsolute(filePath)) return

    const extension = extname(filePath).toLowerCase()
    if (!SOURCE_EXTENSIONS.has(extension)) return

    let stat
    try {
      stat = statSync(filePath)
    } catch {
      return
    }

    if (!stat.isFile()) return
    if (stat.size <= MAX_BYTES) return

    const limit = Number(args.limit)

    const bounded =
      Number.isInteger(limit) &&
      limit > 0 &&
      limit <= MAX_LINES

    if (bounded) return

    output.cancel = true
    output.cancelReason =
      `Token guard blocked an unbounded read of a large source file ` +
      `(${Math.ceil(stat.size / 1024)} KiB). No content was discarded. ` +
      `Use native LSP, Serena symbolic tools, or ast-grep-outline first; ` +
      `if raw text is required, retry read with an appropriate offset and ` +
      `limit <= ${MAX_LINES}. ` +
      `Set MIMOCODE_TOKEN_GUARD=0 only for a deliberate temporary bypass.`
  },
}