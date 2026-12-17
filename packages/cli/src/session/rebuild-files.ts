import type { Config } from "@/config"
import type { ProjectID } from "@/project/schema"
import { basename } from "node:path"
import { Token } from "../util"
import { readBudgeted, readBudgetedSectionAware } from "./budgeted-read"
import { checkpointPath, globalMemoryPath, memoryPath, notesPath } from "./checkpoint-paths"
import type { SessionID } from "./schema"

export function rebuildFilePaths(sessionID: SessionID, projectID: ProjectID) {
  return {
    checkpoint: checkpointPath(sessionID),
    global: globalMemoryPath(),
    project: memoryPath(projectID),
    notes: notesPath(sessionID),
  }
}

export async function readRebuildFiles(cfg: Config.Info, files: ReturnType<typeof rebuildFilePaths>) {
  const caps = cfg.checkpoint?.push_caps
  const [checkpoint, global, project, notes] = await Promise.all([
    readBudgetedSectionAware(files.checkpoint, caps?.checkpoint ?? 11_000),
    readBudgetedSectionAware(files.global, caps?.global ?? 6000),
    readBudgetedSectionAware(files.project, caps?.memory ?? 10_000),
    readBudgeted(files.notes, caps?.notes ?? 6000),
  ])
  return { checkpoint, global, project, notes }
}

/**
 * One top-level `## ` section of a prose file. This is the unit
 * `checkpoint.push_caps.rebuild_optional_total` trims: a section is kept whole
 * or dropped whole, so an omission can always name `path + heading`.
 */
export type ProseSection = { heading: string; body: string }

/** Split a Markdown file into its preamble and its top-level `## ` sections. */
export function splitProseSections(text: string): { preamble: string; sections: ProseSection[] } {
  const preamble: string[] = []
  const sections: ProseSection[] = []
  let inFence = false
  for (const line of text.split("\n")) {
    if (/^(```|~~~)/.test(line)) inFence = !inFence
    if (!inFence && line.startsWith("## ")) {
      sections.push({ heading: line, body: "" })
      continue
    }
    const current = sections.at(-1)
    if (current) current.body = current.body ? `${current.body}\n${line}` : line
    else preamble.push(line)
  }
  return { preamble: preamble.join("\n"), sections }
}

/**
 * `## Rules` and its user-authored synonyms carry hard constraints, so they are
 * protected state rather than optional prose: they are reserved with the
 * mandatory blocks and never trimmed to satisfy an optional budget.
 */
export function isProtectedHeading(heading: string) {
  return /^\s*##\s+(?:rules?|constraints?)\b/i.test(heading)
}

function sectionTokens(section: ProseSection) {
  return Token.estimate(`${section.heading}\n${section.body}`)
}

function omissionHandle(filePath: string, headings: readonly string[]) {
  return [
    "[Omitted for checkpoint.push_caps.rebuild_optional_total — fetch each block by path + heading:]",
    ...headings.map((heading) => `- ${filePath} ${heading}`),
  ].join("\n")
}

export type ProseFit = {
  /** Text to render. The input verbatim when every optional section fits. */
  text: string
  /** Tokens charged to the optional pool: kept optional sections + the handle. */
  spent: number
  /** Headings dropped for lack of optional budget, in file order. */
  omitted: string[]
}

/**
 * Fit one file's prose into `pool` optional tokens. Protected sections and the
 * preamble are reserved (never charged to the pool, never dropped); every other
 * section that still fits is kept, in file order, and every dropped section is
 * named in a `path + heading` handle so the evidence stays fetchable.
 */
export function budgetProse(input: { text: string; path: string; pool: number }): ProseFit {
  const { preamble, sections } = splitProseSections(input.text)
  if (sections.length === 0) {
    // No `## ` boundaries to name: the file is one block, kept whole or
    // replaced by its path handle.
    const cost = Token.estimate(input.text)
    if (cost <= input.pool) return { text: input.text, spent: cost, omitted: [] }
    const handle = omissionHandle(input.path, ["(whole file)"])
    return { text: handle, spent: Token.estimate(handle), omitted: ["(whole file)"] }
  }

  // A notes scratchpad is free-form prose: no heading in it is protected state.
  const protectedHeading = (heading: string) => basename(input.path) !== "notes.md" && isProtectedHeading(heading)
  const optional = sections.filter((section) => !protectedHeading(section.heading))
  const optionalTokens = optional.reduce((sum, section) => sum + sectionTokens(section), 0)
  if (optionalTokens <= input.pool) return { text: input.text, spent: optionalTokens, omitted: [] }

  const kept = new Set<ProseSection>()
  let spent = 0
  for (const section of optional) {
    const cost = sectionTokens(section)
    if (spent + cost > input.pool) continue
    kept.add(section)
    spent += cost
  }

  const render = () => {
    const dropped = optional.filter((section) => !kept.has(section))
    const handle = dropped.length > 0 ? omissionHandle(input.path, dropped.map((s) => s.heading)) : ""
    const text = [
      preamble,
      ...sections
        .filter((section) => protectedHeading(section.heading) || kept.has(section))
        .map((section) => `${section.heading}\n${section.body}`),
      handle,
    ]
      .filter((part) => part.length > 0)
      .join("\n\n")
    return { text, handle, dropped }
  }

  let built = render()
  // The handle costs pool tokens too. Give them back from the tail of the kept
  // sections — an unfetchable omission would defeat the point of the handle.
  while (kept.size > 0 && spent + Token.estimate(built.handle) > input.pool) {
    const last = sections.findLast((section) => kept.has(section))
    if (!last) break
    kept.delete(last)
    spent -= sectionTokens(last)
    built = render()
  }

  return { text: built.text, spent: spent + Token.estimate(built.handle), omitted: built.dropped.map((s) => s.heading) }
}