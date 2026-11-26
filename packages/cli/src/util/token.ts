const ASCII_WORD_BYTES_PER_TOKEN = 6
const UNICODE_WORD_BYTES_PER_TOKEN = 4
const CJK_BYTES_PER_TOKEN = 3
const IDENTIFIER_PART_BYTES_PER_TOKEN = 10
const HEX_LETTERS_PER_TOKEN = 2
const SYMBOL_CODE_UNITS_PER_TOKEN = 2
const EXTRA_SYMBOL_BYTES_PER_TOKEN = 1.5
const DIGIT_BYTES_PER_TOKEN = 3
const WHITESPACE_BYTES_PER_TOKEN = 16

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const IDENTIFIER_BOUNDARY = /(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/

// This approximates cl100k_base from spans and UTF-8 sizes. The general
// Unicode weight undercounts CJK, so CJK gets a higher weight. That still
// undercounts characters split into multiple tokens and overcounts merged
// compounds. The estimate does not model vocabularies or subword merges.
export function estimate(input: string) {
  if (!input) return 0

  // A single space usually merges with the following span.
  const spans =
    / ?(?:([\da-fA-F]{32,128})(?![\p{L}\p{M}\p{N}])|([\p{L}\p{M}]+)|(\p{N}+)|([^\s\p{L}\p{M}\p{N}]+))|(\s+)/gu
  let tokens = 0
  for (let match = spans.exec(input); match; match = spans.exec(input)) {
    const [, hex, letters, digits, symbols, whitespace] = match
    const word = letters || (hex && !/\d/.test(hex) ? hex : undefined)
    if (word) {
      const bytes = Buffer.byteLength(word, "utf8")
      if (bytes === word.length) {
        if (/[a-z][A-Z]|[A-Z]{2}[a-z]/.test(word)) {
          // A member-access dot commonly merges with the first identifier part.
          if (match[0] === word && input[match.index - 1] === ".") tokens -= 1
          for (const part of word.split(IDENTIFIER_BOUNDARY)) {
            tokens += Math.max(1, part.length / IDENTIFIER_PART_BYTES_PER_TOKEN)
          }
        } else {
          tokens += Math.max(1, bytes / ASCII_WORD_BYTES_PER_TOKEN)
        }
      } else {
        tokens += Math.max(1, bytes / (CJK.test(word) ? CJK_BYTES_PER_TOKEN : UNICODE_WORD_BYTES_PER_TOKEN))
      }
    } else if (hex) {
      for (const [run] of hex.matchAll(/\d+|[a-fA-F]+/g)) {
        tokens += Math.ceil(run.length / (/^\d/.test(run) ? DIGIT_BYTES_PER_TOKEN : HEX_LETTERS_PER_TOKEN))
      }
    } else if (digits) {
      tokens += Math.ceil(Buffer.byteLength(digits, "utf8") / DIGIT_BYTES_PER_TOKEN)
    } else if (whitespace) {
      tokens += Math.ceil(Buffer.byteLength(whitespace, "utf8") / WHITESPACE_BYTES_PER_TOKEN)
    } else {
      // ASCII punctuation often merges. Extra UTF-8 bytes in symbols cost more.
      const extraBytes = Buffer.byteLength(symbols, "utf8") - symbols.length
      tokens += Math.max(1, symbols.length / SYMBOL_CODE_UNITS_PER_TOKEN + extraBytes / EXTRA_SYMBOL_BYTES_PER_TOKEN)
    }
  }
  return Math.round(tokens)
}

// Parse a token quantity: plain number, "100K"/"1.5M" (case-insensitive), or
// "40%" of `relativeTo`. Returns undefined when the input is not a valid
// quantity so callers can pick their own error handling.
export function parseQuantity(input: number | string, relativeTo?: number): number | undefined {
  if (typeof input === "number") return Number.isFinite(input) && input >= 0 ? Math.floor(input) : undefined
  const trimmed = input.trim()
  if (trimmed.endsWith("%")) {
    if (relativeTo === undefined) return undefined
    const pct = parseFloat(trimmed.slice(0, -1))
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return undefined
    return Math.floor((relativeTo * pct) / 100)
  }
  const match = trimmed.match(/^(\d+(?:\.\d+)?)([KkMm]?)$/)
  if (!match) return undefined
  const scale = match[2] === "" ? 1 : match[2].toLowerCase() === "k" ? 1_000 : 1_000_000
  return Math.floor(parseFloat(match[1]) * scale)
}

// Compact token count for display: 300000 -> "300K", 1050000 -> "1.05M".
export function format(value: number) {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return `${value}`
}
