# MiMoCode — harness conventions

Injected into every agent via the `instructions` config key. Keep it short: this file
carries policies that change a decision, and nothing else. Command recipes and per-tool
manuals live in `reference/TOOLS.md`; read the relevant part before using semindex,
repowise, `ix` or the browser MCP.

## Sub-agent vocabulary

MiMoCode's sub-agent surface is the **`actor` tool**:

The command surface and its options live in the `actor` tool description. What it does not
carry: extra agents register at `~/.config/mimocode/agent/<name>.md` or
`<project>/.mimocode/agent/<name>.md`.

**Vocabulary mapping.** Skills written for other harnesses name a "Task tool", a
"sub-agent tool", or `subagent_type`. In MiMoCode all of these mean **`actor`**.
Do not conclude that delegation is unavailable because a skill names a tool that
does not exist here — check `actor` first. This has teeth: `impeccable`'s critique
gate (`reference/critique.md`) and `security-audit`'s hunter fan-out both declare
their isolated-sub-agent path *mandatory* whenever a sub-agent tool is exposed,
and both **silently degrade** to a forbidden inline run if you decide it is not.

`task` is a **work-item ledger** (open → in_progress → done), not a sub-agent
mechanism. Do not conflate the two.

`actor send` works in every direction on this build: parent to child, child to `main`, peer to
peer. `actor list` is how a worker finds its peers. Stock upstream without the send patch gives
a subagent no `actor` at all, which is why this is a local patch rather than an upstream default.

**Every long-task brief says two things explicitly:** message `main` on a blocker or a
plan-changing finding instead of waiting for the final report, and `actor list` + `actor send` a
peer directly when you share its surface. A worker that only reports at the end is silent for the
whole task. `codex exec` sessions are OS processes, not actors — they cannot send; only `actor
spawn` children can.

## When a skill needs a "specialist"

Take the first tier that fits:

1. **A real capability boundary** — a different tool set, model, or hard
   isolation (e.g. a strictly read-only reviewer that must not be able to edit).
   Register a real agent: `~/.config/mimocode/agent/<name>.md`, `mode: subagent`.
2. **The same capability with a different instruction.** Do NOT register an
   agent. Keep the prompt as a template inside the skill and spawn `general` with
   it — this is what `deep-research/reference/subagent-prompt.md` already does.
3. **One of the five built-ins.** Spawn `explore`/`general`/`architect`/
   `reviewer`/`vision` directly.

Registering a narrow agent per prompt is the anti-pattern: it bloats the agent
list, and every entry becomes something to maintain and to keep in sync with the
skill that spawned it. Prefer a prompt template.

## Writing prose — one contract, three layers, no pipeline

The writing skills are **not** a pipeline and are **not** loaded per draft. The contract —
routing, the prohibitions, the deletion right, the release — lives in one place,
`hooks/writing-skills.ts`, and reaches the model on every request because that hook is the
only channel the harness guarantees. Do not re-derive it here and do not restate it in a
project AGENTS.md; a project names its own paths and nothing else. The craft rules that only
matter while drafting — section architecture, tense, captions, hedging, the prior art worth
borrowing — live in `reference/WRITING.md`; read that before drafting, not this file.

Three layers, each with one job and one home:

| layer | job | home |
|---|---|---|
| contract | route the output by genre, author it under the deletion right, release it | `hooks/writing-skills.ts` |
| lint | reproducible textual signals on the delivery candidate | `~/.config/vale/.vale.ini` and `~/.local/share/vale/styles/House/` |
| review | material defects needing judgment | the `reviewer` subagent, prose branch |

### The linter

The lint is automatic and independent of which tool wrote the file: `hooks/prose-lint.ts` lints
a prose path named by `write` or `edit`, a prose path named anywhere in a `bash` or `exec`
command, and otherwise prose files that changed in the session directory. A shell command that
names an existing prose file still arms that fallback scan, because the file it wrote may have
had a computed name — but the scan is **best effort, not a guarantee**: it runs `find` to depth
6 under the session directory, takes at most 8 candidates, gives up after 4 seconds, and never
sees a write outside that tree. A command that writes prose without naming it and without a
write-shaped verb (`python render.py` writing `REPORT.md` internally) is missed, so run the
`vale` command the contract block gives you on the final artifact yourself. Findings arrive in
the next request, and a file whose mtime has not changed is not re-reported.

**All six rules warn.** A lexical hit is a question about a phrase; a density hit (negation
above 15% of sentences, "rather than" above 1.5 per 1000 words) is a question about the whole
document. Neither is a verdict, and neither sets an exit code — the demotion from `error`
happened on 2026-11-27 after 25 alerts on 30 real skill files, every one legitimate.

**Scope is the deliverable.** Ledgers (`NOTES.md`, `POSTMORTEM.md`, `AGENT_LOG.md`,
`REVIEWS_*.md`, `CAMPAIGN.md`, `INVENTORY.md`, `review/*.md`, `spec/*.md`) and
instructional/index prose (`README.md`, `SKILL.md`, `AGENTS.md`, `MEMORY*.md`,
`reference/*.md`) are exempt by name in the global config, so no project needs a `.vale.ini`
of its own. That list must stay in step with the contract: a path the contract calls a ledger
is exempt there too, or the two layers disagree about the same file. Silence on an exempt path
is not a pass.

### The reviewer, prose branch

Spawn `actor` with `subagent_type: "reviewer"` and prefix the task with `Writing review`.
Give it the genre, the exact files, the intended contribution and the source paths. The
active prompt is `agent.reviewer.prompt` in `mimocode.jsonc`, not `agent/reviewer.md`. It
returns three finding sets — prose against claims, figures against data, and material that
belongs in a ledger — plus a coverage block (`checked / mismatch / unavailable` for the
headline claims, for units and conditions across sections, and for each display's
script → data → render → caption chain). It claims `READY` only when nothing bearing on a
headline claim is unavailable. One pass per deliverable; a bounded copyedit needs none, and a
second display-only pass is worth it when a generator or its data changed. **Name the
headline claims you expect covered** in the task — the reviewer can only report a missing
row against a list it was given, and an omitted claim is otherwise invisible to both of you.

### Opt-in specialists, retired skills, regression

`research-paper-writing` stays available for explicit ML/CV/ACL venue work. `scientific-writing`
stays available for explicit reporting-guideline or submission work. Both are opt-in
specialists now, not default stages. Three retired skills, `academic-writing`,
`academic-writing-skills` and `humanizer`, are archived at
`~/.local/share/mimocode/archive/skills-2026-11-24/` and indexed in
`~/.agents/skills/SOURCES.md` with a restore command; nothing loads them.

The runnable regression list for this whole layer, and the rule set with its measured ceilings,
are in `reference/TOOLS.md` § Prose lint regression. Re-run it after touching the hook, the
linter or the style.

## Code navigation — pick by question shape

| question | tool |
|---|---|
| literal string or filename | `grep` / `glob` |
| known symbol: definition, references, type, diagnostics | `lsp` |
| syntactic shape, "every call of X", structural rewrite | `ast-grep` |
| reviewing a diff: what actually changed, moves and reformatting ignored | `difft` (difftastic) |
| exact call sites with file:line, blast radius by layer | `ix` (`ix_*` MCP or CLI) |
| fuzzy concept: "where do we handle X", no identifier to guess | repowise `search_codebase` |
| unfamiliar repo: packages, entry points, riskiest files | `repowise report --format md` (CLI; overview is not in the MCP core set) |
| before touching a file: churn, hotspot trend, owners, bus factor | `repowise risk --target <file>` / `repowise risk [revspec]` (CLI) |
| why the code is shaped this way, before a refactor | repowise `get_why` |
| how/where/why in one cited answer | repowise `get_answer` |

`lsp` serves **only files inside the session directory/worktree**, and its results are the
**union** over every server claiming that extension — so an empty or partial answer is a scope
or capability miss, not a failure: fall back to `grep`/`ast-grep` instead of retrying.

**Granularity differs, and a smaller count is not a bug.** Measured on `observe()`: 9 real
call sites per Python `ast`, `ast-grep` returned 9, `ix callers` returned 3 *caller
functions* and correctly collapsed the 7 inside `_self_test`. Enumerate with `ast-grep`,
attribute impact with `ix`, cross-check when the count is decision-critical.

**repowise is a per-repository index, not a service.** It answers only for repos that have
been through `repowise init`; elsewhere it returns empty, so fall back rather than
concluding the code is absent.
Use `semindex` for prose. See `reference/TOOLS.md` under repowise for commit coverage,
Markdown entries, result sources, init and hooks, storage, WAL, `serve` and `doctor`.

**Invocation notes.** Use `ast-grep` directly. See `reference/TOOLS.md` under
Code navigation for the `sg` name collision. `ix` flag and argument details are in the `ix` skill; when
`ix` answers look wrong, run `ix doctor` rather than assuming the graph is empty.

## Local semantic indexes — `semindex`

Choose a corpus by question:

| corpus | contents | ask it |
|---|---|---|
| `traj` | past session transcripts | "how did I solve this before", recovering a command or a decision |
| `memory` | memory tree: checkpoints, MEMORY, notes, task progress | prior conclusions, what was already settled |
| `lit` | meV PDFs and docs | literature, citations, "where did I read this" |
| `lit` pages | every PDF page as an image, same 768d space (`lit-img`) | "which figure/table shows X", plots the text layer never mentions |

A plot’s text layer may contain only axis labels. See `reference/TOOLS.md`
under semindex for search syntax, fused page retrieval, measured results, costs
and generation mechanics.

**Who refreshes what.** `mimo-embedding-experiment` exports `MIMOCODE_SEMANTIC_INDEX=true`
and `MIMOCODE_SEMINDEX_UPDATER=<build>/semindex.py`, and MiMoCode invokes that updater as the
session works, so `traj` and `memory` keep themselves current with no cron job behind them.
`lit` is **not** on that path — the updater is wired to `MIMOCODE_SEMANTIC_MEMORY` and
`MIMOCODE_SEMANTIC_HISTORY` only — so new PDFs appear only when someone runs
`semindex update lit`. Nothing else refreshes any corpus: no cron entry, no systemd timer,
no hook in `mimocode.jsonc`. A stale `lit` is expected, not a fault.

Use it **before** re-deriving something that smells previously settled, and when
the exact words are unknown. Do not use it for exact identifiers, file paths, or
code: `grep`, `lsp`, repowise and `ix` are cheaper and precise there. Snippets
locate a source; read the source before quoting a number.

## Efficient evidence and verification

Use `exec` to batch independent lookups and filter large intermediate results
before returning bounded evidence with source paths. Keep dependent changes sequential.

For material external-library/API uncertainty, use the existing `find-docs`
skill with the project's dependency version and a narrow question. Prefer local
authoritative evidence when sufficient; avoid repeated documentation lookups.

Use `/verify` for repository-aware checks and `/review` for warranted independent
review. `mimo-check -- <program> <args>` retains full raw logs and exit codes;
inspect the raw log when filtered failure evidence is insufficient. Preserve
source, substantive diffs, structured output, and numerical evidence verbatim.

## Browser tools

Load the `agent-browser` skill and use its CLI for ordinary browser work. Keep
snapshots scoped; use full content or screenshots when the task requires them.
Browser MCPs are opt-in and disabled by default, so ordinary work needs no MCP at all;
enable `playwright` in `/mcp` only for richer inspection, and disable it afterwards. Do
not run overlapping browser interfaces for the same task without a concrete need.
