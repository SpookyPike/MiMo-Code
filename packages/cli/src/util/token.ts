const ASCII_WORD_BYTES_PER_TOKEN = 6
const UNICODE_WORD_BYTES_PER_TOKEN = 4
const CJK_BYTES_PER_TOKEN = 3
const IDENTIFIER_PART_BYTES_PER_TOKEN = 10
const HEX_LETTERS_PER_TOKEN = 2
const BASE64_BYTES_PER_TOKEN = 1.4
const SYMBOL_CODE_UNITS_PER_TOKEN = 2
const EXTRA_SYMBOL_BYTES_PER_TOKEN = 1.5
const DIGIT_BYTES_PER_TOKEN = 3
const WHITESPACE_BYTES_PER_TOKEN = 16

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const LATIN_AND_CJK_RUNS =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|\p{Script=Latin}[\p{Script=Latin}\p{M}]*)/u
const IDENTIFIER_BOUNDARY = /(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/

function asciiWordTokens(word: string, precededByDot: boolean) {
  if (word.length < 2 || !/[a-z][A-Z]|[A-Z]{2}[a-z]/.test(word)) return Math.max(1, word.length / ASCII_WORD_BYTES_PER_TOKEN)
  // A member-access dot commonly merges with the first identifier part.
  let tokens = precededByDot ? -1 : 0
  for (const part of word.split(IDENTIFIER_BOUNDARY)) {
    tokens += Math.max(1, part.length / IDENTIFIER_PART_BYTES_PER_TOKEN)
  }
  return tokens
}

function longAlphanumericTokens(run: string, precededByDot: boolean) {
  let tokens = 0
  for (let start = 0; start < run.length; ) {
    // ASCII digits end at 57. All other characters in this run are letters.
    const digit = run.charCodeAt(start) <= 57
    let end = start + 1
    while (end < run.length && (run.charCodeAt(end) <= 57) === digit) end++
    const length = end - start
    if (digit) tokens += Math.ceil(length / DIGIT_BYTES_PER_TOKEN)
    else if (length === 1) tokens += 1
    else tokens += asciiWordTokens(run.slice(start, end), start === 0 && precededByDot)
    start = end
  }
  return tokens
}

// This approximates cl100k_base from spans and UTF-8 sizes. The general
// Unicode weight undercounts CJK, so CJK gets a higher weight. That still
// undercounts characters split into multiple tokens and overcounts merged
// compounds. The estimate does not model vocabularies or subword merges.
export function estimate(input: string) {
  if (!input) return 0

  // A single space usually merges with the following span.
  // Check encoded runs only at their start, including when the run is too
  // long to be a digest. Mixed-case base64 also needs digits and +, / or padding.
  // Ordinary text can skip the encoded-span alternatives altogether.
  const encoded = /[A-Za-z\d+/]{32}/.test(input)
  const spans = encoded
    ? / ?(?:(?=[A-Za-z\d+/]{128})(?<![A-Za-z\d+/])(?=[A-Za-z\d+/]*[A-Z])(?=[A-Za-z\d+/]*[a-z])(?=[A-Za-z\d+/]*\d)(?=[A-Za-z\d+/]*(?:[+/]|=))([A-Za-z\d+/]+={0,2})(?![A-Za-z\d+/=])|([A-Za-z\d]{129,})|(?=[\da-fA-F]{32})(?<![\p{L}\p{M}\p{N}])([\da-fA-F]{32,128})(?![\p{L}\p{M}\p{N}])|([\p{L}\p{M}]+)|(\p{N}+)|([^\s\p{L}\p{M}\p{N}]+))|(\s+)/gu
    : / ?(?:([\p{L}\p{M}]+)|(\p{N}+)|([^\s\p{L}\p{M}\p{N}]+))|(\s+)/gu
  const spanOffset = encoded ? 3 : 0
  let tokens = 0
  for (let match = spans.exec(input); match; match = spans.exec(input)) {
    const base64 = encoded && match[1]
    const longAlphanumeric = encoded && match[2]
    const hex = encoded && match[3]
    const letters = match[spanOffset + 1]
    const digits = match[spanOffset + 2]
    const symbols = match[spanOffset + 3]
    const whitespace = match[spanOffset + 4]
    const word = letters || (hex && !/\d/.test(hex) ? hex : undefined)
    const precededByDot = input[match.index - 1] === "." && match[0][0] !== " "
    if (base64) {
      tokens += base64.length / BASE64_BYTES_PER_TOKEN
    } else if (longAlphanumeric) {
      tokens += longAlphanumericTokens(longAlphanumeric, precededByDot)
    } else if (word) {
      const bytes = word.length === 1 && word.charCodeAt(0) < 128 ? 1 : Buffer.byteLength(word, "utf8")
      if (bytes === word.length) {
        tokens += asciiWordTokens(word, precededByDot)
      } else {
        // Count Latin and CJK runs separately so a CJK character does not
        // increase the weight of neighboring Latin or Cyrillic letters.
        const runs = CJK.test(word) || /[a-z]/i.test(word) ? word.split(LATIN_AND_CJK_RUNS) : [word]
        for (const run of runs) {
          if (!run) continue
          const size = runs.length === 1 ? bytes : Buffer.byteLength(run, "utf8")
          const weight = size === run.length
            ? ASCII_WORD_BYTES_PER_TOKEN
            : CJK.test(run) ? CJK_BYTES_PER_TOKEN : UNICODE_WORD_BYTES_PER_TOKEN
          tokens += Math.max(1, size / weight)
        }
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
