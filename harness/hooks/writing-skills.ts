/**
 * Writing contract for MiMoCode.
 *
 * WHY THIS EXISTS.  An earlier version of this hook named a four-step pipeline
 * through the writing skills.  That pipeline could not work: the harness never
 * auto-loads a skill, so the only step that reliably ran was this block.  Worse,
 * its last line -- "state each finding once, in the shortest sentence that
 * carries the evidence" -- was an instruction to produce an inventory, and the
 * 2026-11-24 Forte reproduction shipped exactly that: 26% of its sentences
 * carried a negation, 12 "rather than", four "Provenance:" labels, and three
 * paragraphs of debug chronology in the Methods, while four skills overlapped
 * and none of them was permitted to delete anything.
 *
 * WHAT REPLACED IT.  One contract with three jobs and no skill call: route the
 * output by genre, author it under the deletion right, release it through the
 * linter and -- for a paper -- one reviewer pass.  The rules that survive are
 * here; the additive-only ones are in the archived skills.  Design record:
 * /var/tmp/codex-run-writing-system/final.md, summarised in
 * ~/.config/mimocode/AGENTS.md section "Writing prose".
 *
 * SCOPE.  Prose the user asked for as a deliverable: a paper, a report, a docs
 * page, a brief.  Not README files, code comments, commit messages or chat
 * replies.  The block stays short because it is paid for on every turn.
 *
 * Installation: cp hooks/writing-skills.ts ~/.config/mimocode/hooks/
 */

const GATE = `WRITING CONTRACT. For a prose deliverable — a paper, a report, a docs page, a brief — not for README, code comments, commit messages or chat.

ROUTE: an explicit genre wins, then the project's own assignment, then the destination, and the reader's purpose only when the path is silent:
  paper/, a manuscript, its supplement -> PAPER
  REPORT.md, docs/, a brief, a runbook -> REPORT
  NOTES, POSTMORTEM, review/, spec/, AGENT_LOG, CAMPAIGN, INVENTORY -> LEDGER
  conversation                          -> REPLY
An unknown path is not a ledger; a public postmortem is a ledger even when the name looks like a report; an inline deliverable is classified like a file, not as chat.

PAPER and REPORT carry results, not the road: no failed attempts or review rounds, no readiness certificate, no provenance labels, no unperformed work written as a result. Those go to the LEDGER, which keeps the chronology, the failures, the findings and the evidence paths — ugly is fine, incomplete is not. REPLY answers without narrating the process.

Keep every number, unit, citation, uncertainty and causal strength, and never invent one.

Only the author may add or delete deliverable content: the linter and the reviewer return findings, and neither is allowed to be the reason a sentence survives.

RELEASE: run ~/.local/bin/vale --minAlertLevel=warning on the final artifact and answer every finding — repair what is real, leave what is not. A paper, a substantive report, or any edit that moves a claim, a number or a display gets one reviewer pass — genre, files, contribution, sources, file:line findings. Never claim a check you did not run. Authoring rules — one paragraph one job, confidence in both directions, section architecture, tense, captions, the prior art worth borrowing: ~/.config/mimocode/reference/WRITING.md, read it before drafting.`

export default {
  // Injected before every LLM call.  Unconditional: the transform hook gets no
  // prompt text, so it cannot tell a prose turn from a shell turn.
  "experimental.chat.system.transform": async (
    _input: { sessionID?: string; model: unknown },
    output: { system: string[] },
  ) => {
    output.system.push(GATE)
  },
}