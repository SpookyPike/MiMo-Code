import { Token } from "../util"

export interface BudgetedReadResult {
  text: string
  truncated: boolean
  totalTokens: number
  budgetTokens: number
}

function fitPrefix(text: string, fits: (prefix: string) => boolean) {
  let best = ""
  let low = 1
  let high = text.length
  while (low <= high) {
    const length = Math.floor((low + high) / 2)
    const prefix = text.slice(0, length).replace(/[\uD800-\uDBFF]$/, "")
    if (fits(prefix)) {
      best = prefix
      low = length + 1
    } else {
      high = length - 1
    }
  }
  return best
}

function truncationHint(filePath: string, budgetTokens: number, totalTokens: number) {
  return `\n\n⚠️ Truncated at ~${budgetTokens} tokens. ${filePath} is ~${totalTokens} tokens total. `
}

function shortWarning(budgetTokens: number) {
  return Token.estimate("…") <= budgetTokens ? "…" : ""
}

type ReadInput = { fullText: string; fileBytes: number; bomBytes: number }

async function readInput(filePath: string): Promise<ReadInput | undefined> {
  const bytes = await Bun.file(filePath).bytes().catch(() => undefined)
  if (!bytes) return undefined
  const bomBytes = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0
  return { fullText: new TextDecoder().decode(bytes), fileBytes: bytes.length, bomBytes }
}

function shellPath(filePath: string) {
  return "'" + filePath.replaceAll("'", "'\\''") + "'"
}

function truncatePlain(input: ReadInput, filePath: string, budgetTokens: number, totalTokens: number) {
  const { fullText, fileBytes, bomBytes } = input
  const hint = truncationHint(filePath, budgetTokens, totalTokens)
  const fileArgument = shellPath(filePath)
  const canResumeByByte = Buffer.byteLength(fullText, "utf8") + bomBytes === fileBytes
  const render = (prefix: string) => {
    // The read tool clips long lines. Use a one-based byte offset, including
    // any BOM removed when decoding. Re-read the file if decoding changed its size.
    const command = canResumeByByte
      ? `tail -c +${Buffer.byteLength(prefix, "utf8") + bomBytes + 1} < ${fileArgument}`
      : `cat < ${fileArgument}`
    return prefix + hint + `Run \`${command}\` for ${canResumeByByte ? "the rest" : "full content"}.`
  }
  const fits = (prefix: string) => Token.estimate(render(prefix)) <= budgetTokens
  if (!fits("")) return shortWarning(budgetTokens)
  return render(fitPrefix(fullText, fits))
}

export async function readBudgeted(
  filePath: string,
  budgetTokens: number,
): Promise<BudgetedReadResult | undefined> {
  const input = await readInput(filePath)
  if (!input) return undefined
  const { fullText } = input
  const totalTokens = Token.estimate(fullText)
  const budget = { totalTokens, budgetTokens }
  if (totalTokens <= budgetTokens) return { ...budget, text: fullText, truncated: false }
  return { ...budget, text: truncatePlain(input, filePath, budgetTokens, totalTokens), truncated: true }
}

type Section = {
  header: string
  italic: string
  body: string[]
  indexLines: string[]
}

function parseSections(text: string): { preamble: string[]; sections: Section[] } {
  const preamble: string[] = []
  const sections: Section[] = []
  let current: Section | null = null
  let italicSeen = false

  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) {
      if (current) sections.push(current)
      current = { header: line, italic: "", body: [], indexLines: [] }
      italicSeen = false
      continue
    }
    if (current) {
      if (!italicSeen && line.startsWith("_") && line.endsWith("_")) {
        current.italic = line
        italicSeen = true
        continue
      }
      if (/^- See \S+\.md \(\d+/.test(line.trim())) current.indexLines.push(line)
      current.body.push(line)
    } else {
      preamble.push(line)
    }
  }
  if (current) sections.push(current)
  return { preamble, sections }
}

export async function readBudgetedSectionAware(
  filePath: string,
  budgetTokens: number,
): Promise<BudgetedReadResult | undefined> {
  const input = await readInput(filePath)
  if (!input) return undefined
  const { fullText } = input
  const totalTokens = Token.estimate(fullText)
  const budget = { totalTokens, budgetTokens }
  if (totalTokens <= budgetTokens) return { ...budget, text: fullText, truncated: false }

  const { preamble, sections } = parseSections(fullText)
  if (!sections.length) {
    return { ...budget, text: truncatePlain(input, filePath, budgetTokens, totalTokens), truncated: true }
  }

  const readHint = `Run \`cat < ${shellPath(filePath)}\` for full content.`
  const hint = truncationHint(filePath, budgetTokens, totalTokens) + readHint
  const bodies = sections.map(() => "")
  const render = () =>
    [...preamble, ...sections.flatMap((sec, i) => [sec.header, sec.italic, ...sec.indexLines, bodies[i], ""])].join("\n")
  const skeleton = render()
  if (Token.estimate(skeleton + hint) > budgetTokens) {
    const structureHint = `\n\n⚠️ Only structure shown. ${readHint}`
    const fits = (prefix: string) => Token.estimate(prefix + structureHint) <= budgetTokens
    const text = fits("") ? fitPrefix(skeleton, fits) + structureHint : shortWarning(budgetTokens)
    return { ...budget, text, truncated: true }
  }

  // Reserve all headings and the warning before adding body text.
  for (const [i, sec] of sections.entries()) {
    const body = sec.body.filter((line) => !sec.indexLines.includes(line)).join("\n")
    if (!body) continue
    const fits = (prefix: string) => {
      bodies[i] = prefix
      return Token.estimate(render() + hint) <= budgetTokens
    }
    if (!fits(body)) bodies[i] = fitPrefix(body, fits)
  }
  return { ...budget, text: render() + hint, truncated: true }
}
