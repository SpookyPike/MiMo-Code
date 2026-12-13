/**
 * Pure tool-result preview budget — shared by `Truncate.output` and history FTS.
 * No Log / Effect / filesystem imports so Node harnesses can load this path.
 */

import { estimate } from "../util/token"

export const MAX_LINES = 2000
export const MAX_BYTES = 50 * 1024

/**
 * Model-facing shell budget, shared by `bash` and by `exec_command` (which
 * routes into it). The default is what a caller that names no budget gets; the
 * ceiling is enforced at the tool, so neither a direct caller nor a nested one
 * can ask for an unbounded result.
 *
 * The default is deliberately small: every truncated result keeps an immutable
 * original on disk, so a shorter first admission costs one bounded `read`
 * instead of re-running the command. A caller that needs more inline text asks
 * for it explicitly (up to `MAX_OUTPUT_TOKENS_CEILING`).
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 2_000
export const MAX_OUTPUT_TOKENS_CEILING = 8_000

const ERROR_PATTERN = /error|exception|failed|fatal|traceback|panic|exit code/i
const TAIL_SCAN_CHARS = 2048
/** Upper bound for "...N lines/bytes omitted/truncated..." markers so head/tail content + marker ≤ maxBytes. */
const MARKER_RESERVE = 128

export type PreviewResult = { content: string; truncated: false } | { content: string; truncated: true }

export interface PreviewOptions {
  maxLines?: number
  maxBytes?: number
  direction?: "head" | "tail" | "head+tail"
  pressureCaps?: boolean
  outcome?: "success" | "error"
  /** Tool id recorded on the retained original, for provenance. */
  tool?: string
  /** Owning session/part of the retained original, so its pin can be released. */
  sessionID?: string
  messageID?: string
}

/** Take a UTF-8 prefix of `line` that fits in `maxBytes` (single-line giant outputs). */
function sliceLineToBytes(line: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  if (Buffer.byteLength(line, "utf-8") <= maxBytes) return line
  let end = 0
  let bytes = 0
  for (const ch of line) {
    const n = Buffer.byteLength(ch, "utf-8")
    if (bytes + n > maxBytes) break
    bytes += n
    end += ch.length
  }
  return line.slice(0, end)
}

/** UTF-8-safe byte prefix: never splits a multi-byte character. */
export function headBytes(text: string, maxBytes: number) {
  const buf = Buffer.from(text, "utf-8")
  if (buf.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString("utf-8")
}

/**
 * UTF-8-safe byte suffix, preferring whole lines. A single line larger than the
 * budget is sliced by bytes (a continuation-byte scan keeps it valid UTF-8), so
 * a giant one-line output still yields a usable tail.
 */
export function tailBytes(text: string, maxBytes: number) {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return {
      text,
      cut: false,
    }
  }

  const lines = text.split("\n")
  const out: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const size = Buffer.byteLength(lines[i], "utf-8") + (out.length > 0 ? 1 : 0)
    if (bytes + size > maxBytes) {
      if (out.length === 0) {
        const buf = Buffer.from(lines[i], "utf-8")
        let start = buf.length - maxBytes
        if (start < 0) start = 0
        while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
        out.unshift(buf.subarray(start).toString("utf-8"))
      }
      break
    }
    out.unshift(lines[i])
    bytes += size
  }
  return {
    text: out.join("\n"),
    cut: true,
  }
}

/**
 * Bytes of tail the fit keeps even when the budget is exhausted. The end of an
 * output is where the failure line and the useful summary sit, so it is worth
 * a few tokens of overshoot on a pathologically small budget.
 */
const TAIL_FLOOR_BYTES = 64

/**
 * Fit a head/tail preview to an estimated-token budget.
 *
 * `render` builds the final text from the head and tail, so everything else in
 * the result — warning line, omission marker, metadata, recovery locator — is
 * charged against the same budget instead of riding along for free. Head and
 * tail shrink together until the render fits, keeping the smaller end intact.
 * When even that cannot fit (a caller asked for a tiny payload), the render is
 * returned as-is: the recovery locator is worth more than the budget it
 * overshoots, and dropping it would leave the truncated result unrecoverable.
 */
export function fitTokenBudget(
  budget: number,
  head: string,
  tail: string,
  render: (head: string, tail: string) => string,
) {
  let h = head
  let t = tail
  let output = render(h, t)
  for (let i = 0; i < 4; i++) {
    if (estimate(output) <= budget) break
    const hBytes = Buffer.byteLength(h, "utf-8")
    const tBytes = Buffer.byteLength(t, "utf-8")
    if (hBytes === 0 && tBytes === 0) break
    // What the fixed text costs on its own — warning line, omission marker,
    // metadata, recovery locator. The rest of the budget is shared between head
    // and tail by size, so both ends of the output survive the cut instead of
    // one being emptied. The scale comes from the content's own token count, so
    // it converges in a step or two even when the fixed text dominates.
    const content = Math.max(0, budget - estimate(render("", "")))
    const contentTokens = estimate(h) + estimate(t)
    // 5% headroom: the estimate rounds per span, so an exact scale lands a
    // token or two over the budget and the loop would shave bytes forever.
    const scale = contentTokens > 0 ? Math.min(1, (content * 0.95) / contentTokens) : 1
    const nextH = headBytes(h, Math.floor(hBytes * scale))
    const nextT = tailBytes(t, Math.max(Math.min(tBytes, TAIL_FLOOR_BYTES), Math.floor(tBytes * scale))).text
    if (nextH === h && nextT === t) break
    h = nextH
    t = nextT
    output = render(h, t)
  }
  return { output, head: h, tail: t }
}

/**
 * Pure tool-result preview. Shared by `Truncate.output` (model-facing tool
 * results) and history FTS extract — same budget and head/tail policy.
 * Does not write files; `Truncate.output` adds the full-output path hint.
 *
 * Omission markers are included in the byte budget (`MARKER_RESERVE`), so
 * returned `content` stays within `maxBytes`.
 */
export function previewToolOutput(text: string, options: PreviewOptions = {}): PreviewResult {
  let maxLines = options.maxLines ?? MAX_LINES
  let maxBytes = options.maxBytes ?? MAX_BYTES
  const direction = options.direction ?? "head+tail"
  if (options.pressureCaps) {
    maxLines = Math.floor(maxLines / 2)
    maxBytes = Math.floor(maxBytes / 2)
  }

  const lines = text.split("\n")
  const totalBytes = Buffer.byteLength(text, "utf-8")
  if (lines.length <= maxLines && totalBytes <= maxBytes) {
    return { content: text, truncated: false }
  }

  // Content budget leaves room for the truncation/omission marker.
  const contentBytes = Math.max(0, maxBytes - MARKER_RESERVE)

  if (direction === "head+tail") {
    const tailScan = text.length > TAIL_SCAN_CHARS ? text.slice(-TAIL_SCAN_CHARS) : text
    const hasErrors = ERROR_PATTERN.test(tailScan)
    if (hasErrors) {
      const headMaxLines = Math.floor(maxLines * 0.7)
      const headMaxBytes = Math.floor(contentBytes * 0.7)
      const tailMaxLines = maxLines - headMaxLines
      const tailMaxBytes = contentBytes - headMaxBytes
      const headOut: string[] = []
      let headBytes = 0
      for (let i = 0; i < lines.length && headOut.length < headMaxLines; i++) {
        const size = Buffer.byteLength(lines[i]!, "utf-8") + (i > 0 ? 1 : 0)
        if (headBytes + size > headMaxBytes) {
          if (headOut.length === 0 && headMaxBytes > 0) {
            headOut.push(sliceLineToBytes(lines[i]!, headMaxBytes))
            headBytes = Buffer.byteLength(headOut[0]!, "utf-8")
          }
          break
        }
        headOut.push(lines[i]!)
        headBytes += size
      }
      const tailOut: string[] = []
      let tailBytes = 0
      for (let i = lines.length - 1; i >= 0 && tailOut.length < tailMaxLines; i--) {
        const size = Buffer.byteLength(lines[i]!, "utf-8") + (tailOut.length > 0 ? 1 : 0)
        if (tailBytes + size > tailMaxBytes) {
          if (tailOut.length === 0 && tailMaxBytes > 0) {
            const sliced = sliceLineToBytes(lines[i]!, tailMaxBytes)
            tailOut.unshift(sliced.length < lines[i]!.length ? `…${sliced}` : sliced)
            tailBytes = Buffer.byteLength(tailOut[0]!, "utf-8")
          }
          break
        }
        tailOut.unshift(lines[i]!)
        tailBytes += size
      }
      // Head/tail may both slice the same giant line; never emit a negative count.
      const omitted = Math.max(0, lines.length - headOut.length - tailOut.length)
      return {
        content: `${headOut.join("\n")}\n\n... ${omitted} lines omitted — showing head and tail ...\n\n${tailOut.join("\n")}`,
        truncated: true,
      }
    }
  }

  const out: string[] = []
  let bytes = 0
  let hitBytes = false
  if (direction === "head" || direction === "head+tail") {
    for (let i = 0; i < lines.length && i < maxLines; i++) {
      const size = Buffer.byteLength(lines[i]!, "utf-8") + (i > 0 ? 1 : 0)
      if (bytes + size > contentBytes) {
        // Single-line giants: keep a head slice instead of emitting only the marker.
        if (out.length === 0 && contentBytes > 0) {
          out.push(sliceLineToBytes(lines[i]!, contentBytes))
          bytes = Buffer.byteLength(out[0]!, "utf-8")
        }
        hitBytes = true
        break
      }
      out.push(lines[i]!)
      bytes += size
    }
    const removed = Math.max(0, hitBytes ? totalBytes - bytes : lines.length - out.length)
    const unit = hitBytes ? "bytes" : "lines"
    return {
      content: `${out.join("\n")}\n\n...${removed} ${unit} truncated...`,
      truncated: true,
    }
  }

  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const size = Buffer.byteLength(lines[i]!, "utf-8") + (out.length > 0 ? 1 : 0)
    if (bytes + size > contentBytes) {
      if (out.length === 0 && contentBytes > 0) {
        const line = lines[i]!
        const sliced = sliceLineToBytes(line, contentBytes)
        out.unshift(sliced.length < line.length ? `…${sliced}` : sliced)
        bytes = Buffer.byteLength(out[0]!, "utf-8")
      }
      hitBytes = true
      break
    }
    out.unshift(lines[i]!)
    bytes += size
  }
  const removed = Math.max(0, hitBytes ? totalBytes - bytes : lines.length - out.length)
  const unit = hitBytes ? "bytes" : "lines"
  return {
    content: `...${removed} ${unit} truncated...\n\n${out.join("\n")}`,
    truncated: true,
  }
}
