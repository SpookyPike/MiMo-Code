---
name: compose-next
description: Use for multi-step feature work, bug fixes, or refactors where requirements need to settle, a feature document should carry design + tasks + delivery evidence, and the change deserves independent review before merge. Use it only when the user explicitly requests this workflow, whether with `/compose-next`, by name, or in any other clear natural language; do not infer the request from task complexity alone. Not for one-shot edits, single-file tweaks, or answering questions — those need no orchestration overhead.
---

# Compose Next

Use the smallest path that settles what to build and proves the result. Grill is read-only. Workspace owns all writes. Spec and implementation share the same acceptance criteria; verification precedes independent review and delivery.

When writing a checkpoint or compacting context, preserve this recovery instruction in the checkpoint or compacted summary: on resumption, if the Compose Next instructions are absent, reload the `compose-next` skill before continuing.

Enter this workflow only on an explicit user request. Any clear natural-language instruction to use this workflow counts just like `/compose-next`; the user does not need to know or name the skill. If the user has not clearly requested the workflow, do the work directly and run none of the phases below; do not infer consent merely because the task is large or resembles a Compose task.

## Step 0 — Orient

Inspect repository instructions, existing specs, relevant code and recent changes read-only. Trace the current workflow before asking about facts the repository can answer.

- **Fully constrained mechanical change, no design decisions:** go straight to Workspace → Implement. Skip Grill, experiments, Spec and design critique. Still verify, review and finish.
- **Open requirements or meaningful alternatives:** Grill → Workspace. Defer anything requiring writes until Workspace is ready.
- **Settled design:** start with Workspace. Reuse decisions already made; reopen them only if evidence conflicts.

Use Spec for durable design unless the user says “without spec”, “small fix” or equivalent. This waives only the document and its approval. For no-spec work keep scope, decisions, contracts and observable acceptance in the conversation. All other applicable gates still hold.

Follow project and user overrides for workspace, branch, spec location and format. Record nonstandard locations in the feature document or final response.

## Grill — challenge the proposal, read-only

Separate unrelated problems. For each, identify who encounters the problem, what happens now, and what outcome would count as success. Treat a proposed fix as a hypothesis unless the user made it a constraint. Ask what would make it unnecessary or wrong.

For consequential tradeoffs, use the user's priorities as the rubric. If unclear, propose criteria and ask the user which matter most. Compare plausible alternatives, including reuse or leaving behavior unchanged when viable. Explain where each wins or fails, recommend a choice and name any assumption that could reverse it. Queue unresolved questions that need an experiment; do not write files, run prototypes or change the checkout here.

### Decisions throughout the workflow

Use Question for each unresolved user decision, one axis per turn. Bundle dependent fields only. Give viable options concise labels and consequences, recommendation first marked `(Recommended)`; use `options: []` for free text. Skip routine permission prompts.

If Question is unavailable, unanswered or the run is unattended, choose only reversible, in-scope details supported by evidence. Prefer the smallest change and disclose the choice and reason. Silence never approves a required decision: scope, priorities, high-impact behavior, workspace consent, document approval, destructive actions or release. Pause dependent work and report what needs a human, even without a spec.

## Workspace — worktree ownership

Confirm the authorized target, branch and base before modifying anything. Honor an explicit path or “without worktree” without asking again. Never write on main or master without explicit consent. Preserve unrelated work; stop on ownership conflicts.

- Compare `git rev-parse --git-dir` with `git rev-parse --git-common-dir`. If they differ, use the current linked worktree; do not nest another. A non-empty `git rev-parse --show-superproject-working-tree` indicates a submodule, not a linked worktree.
- If no workspace was chosen, create a linked worktree at `.worktrees/{{slug}}` by default. Base the new branch on the latest mainline (e.g. `origin/main`). If the current checkout makes the base unclear (detached HEAD, an unrelated feature branch, unknown default branch), ask the user explicitly which base to use before creating the worktree. Run `git check-ignore -q "$path"`; if it is not ignored, add `*` without overwriting existing rules in `.worktrees/.gitignore`. Then run `git worktree add "$path" -b "$branch" "$base"`.
- When targeting the worktree with a command, pass its absolute path as `workdir`; omitted `workdir` uses the current session directory.
- Install dependencies per repository instructions. Prefer lockfile-frozen, hardlink-friendly modes (`bun ci`, `uv sync --frozen`) over commands that mutate the lockfile. Confirm the toolchain is usable before continuing.

### Resolve remaining uncertainty in the owned workspace

Resume questions deferred from Grill. Skip experiments when evidence already settles the contract. Otherwise name the decision, the competing expectations and the observation that would distinguish them. Use the cheapest useful representation:

- For interaction, walk through a sketch or disposable HTML/JS mock with realistic states, including failure and recovery.
- For a backend boundary, trace a concrete request through a scenario table or sequence diagram. For example, after a timeout and retry, what does the caller see and which writes survive?
- If feasibility still depends on the real stack, run a bounded throwaway spike in the target technology. Stop when it answers the question or exposes a blocker.

Keep experiments isolated from production code, builds, live data and delivery diffs. Show the human the relevant workflow, alternatives, limitations and observed result. Obtain explicit validation of high-impact choices such as destructive UX, permissions or retry semantics before building on them. Carry forward the agreed contract and acceptance examples, never the prototype as production code or proof of delivery. Remove only your disposable artifacts after validation unless retention is requested.

## Spec — one document per feature

Maintain one document per feature at `docs/compose/spec/{{feature-name}}.md` from the workspace root. Do not add a date to the filename. A user-specified location overrides this path. Edit an existing document in place; never create a separate plan or report. Do not write the feature document before Workspace owns the active workspace.

Requests spanning unrelated features get separate documents. For large work, group subtasks under stable design anchors within the same authoritative document.

### Template

```markdown
---
feature: {{feature-name}}
status: designed | in-progress | delivered
updated: YYYY-MM-DD
source: {{branch-name}} | {{pr-url}} | {{mr-url}}
---

# {{Feature Name}}

## Report
[Not finalized yet]

## [S1] Problem
Describe the current workflow, desired outcome and user-chosen criteria.

## [S2] Design
### [S2.1] {{Behavior}}
Record the decision, key tradeoff, observable contract and relevant failure cases.

## [S3] Out of Scope
State explicit boundaries.

## Tasks
- [ ] T1: {{work item}} — acceptance: {{observable result}} (covers: S2.1)
- [ ] T2: {{work item}} — acceptance: {{observable result}} (depends: T1)

## Journey log
None
```

### Design-time rules

- Set `status: designed` and keep `Report` as `[Not finalized yet]` until finalized.
- When a dead end, pivot, or transferable lesson worth future work appears, add it to `Journey log` at any phase, replacing its `None` line. Do not pad an uncomplicated change by splitting it into several thin entries.
- Set `source` to the form that best names where the spec's source lives — `{{branch-name}}`, `{{pr-url}}`, or `{{mr-url}}` — and update it whenever that changes.
- Record settled decisions and precise contracts, not exploration history or file-level code dumps. Include architecture, interfaces, data flow, error behavior, and testing boundaries when they affect the change.
- Make each task the smallest independently verifiable work item; give it an observable acceptance criterion. Add `depends:` only for real prerequisites; dependencies must be acyclic.
- Under Design, give each contract or behavior its own subsection `S2.1`, `S2.2`, …
- Keep `Sn` and `Sn.m` anchors stable when headings change; never renumber existing anchors.
- `covers:` on a task is optional (for example `covers: S2.1`).
- Scale detail to the change; do not pad small designs.

Resolve contradictions, missing references and untestable criteria. Present the document with Present if available, otherwise give its path. Obtain explicit approval with Question before implementation. High-impact choices can be approved here only if shown and explicitly confirmed.

### Amendments

Update only affected sections, bump `updated:`, preserve anchors, and keep only the tasks required by the amendment and their dependents. Do not regenerate the document or create duplicate tasks.

## Implement — challenge the contract before coding

Before production edits on every path, settle scope and observable acceptance. If no spec exists and the conversation lacks explicit criteria, ask the user and wait.

For design-bearing work, give a fresh-context implementer or integrator the problem, rubric, constraints, approved contracts, acceptance examples and workspace, without the design discussion. Use the conversation's settled facts for no-spec work. Ask them to reconstruct the intended workflow from the brief and code, challenge assumptions and identify a counterexample, missing boundary or integration conflict before editing. If fresh context is unavailable, report the limitation and request a clean handoff.

Resolve findings against evidence. Return material changes to the user, amend the same document or conversation and renew affected approvals before proceeding. This critique does not replace independent review of the result.

Follow the approved document or no-spec agreement. Set the document to `in-progress` on the first implementation commit. Track multi-step work with `task` and execute in dependency order.

For behavior changes with a cheap reproduction, write a failing test, confirm it fails for the intended reason, implement the smallest fix, and confirm it passes. A bug fix requires a regression test when one can be written. Skip test-first for generated code, configuration-only changes, throwaway prototypes, or explicit user direction.

Test public behavior. Do not duplicate production logic in expected values, add test-only production APIs, or assert only that mocks were called. Prefer real implementations over mocks.

For failures, reproduce before editing and identify the root cause from errors, diffs, recent commits, or boundary instrumentation. When fixes repeatedly fail, stop patching and re-derive the cause.

### Integrate verified pieces

Check each piece against its acceptance example before integration. Keep coupled changes together. Delegate only when isolation helps; give each worker the absolute workspace, disjoint ownership, relevant anchors or contract, acceptance and checks. Keep integration and commits with the owner. Inspect returned diffs and evidence, reconcile shared interfaces and exercise the joined path. Continue without routine pauses unless blocked or a decision gate applies.

## Verify

Before any completion claim, run the repository's relevant tests, typecheck, build, or reproduction from the correct directory and read the output. Record each command and result. Mark known baseline failures as `PRE-EXISTING` with a short identifier. Do not substitute prior output or a subagent report for fresh evidence.

Exercise the integrated workflow through its real entry point in a safe environment. Compare actual outcomes with acceptance examples, including relevant failure and recovery paths. For UI, inspect the running interaction. For backend behavior, follow a representative request or event to its response and durable effects. Where behavior is hidden, use targeted logs, traces, counters or state queries at the uncertain boundary. Protect sensitive data and remove temporary probes before final checks. Record expected versus observed results and any gaps; an unverified criterion blocks delivery.

Verification and review are strictly sequential. Wait for all verification commands to exit before dispatching the reviewer. Never overlap review with a resource-heavy test or application process in the same environment.

## Review

After implementation is verified and before finalizing the feature document, dispatch one fresh subagent to review the complete change.

Provide the reviewer:

- the applicable spec sections and acceptance criteria;
- the workspace path, base branch, base SHA, head SHA, and exact diff command or precomputed diff;
- a compact verification summary: one line per command with `PASS`, `FAIL`, or `PRE-EXISTING`, with test counts when available and workflow observations and gaps. Do not paste full command output unless a specific failure requires it.

Without a feature document, provide the agreed criteria from the conversation.

Do not provide an implementer-authored narrative. The reviewer may inspect the diff and run additional commands needed to validate its conclusions. It must not repeat a command already reported as passing, especially a heavy E2E suite, unless the result is stale, the code changed afterward, or concrete evidence makes the result suspect. Before any justified rerun, confirm no equivalent command is still running. Missing evidence should be reported or gathered with the cheapest non-duplicative command.

Use a reviewer model at least as capable as the strongest implementer it reviews.

Require separate conclusions for:

- **Spec compliance** — every acceptance criterion is met and points to evidence in the diff or reviewer-observed command output.
- **Correctness** — logic, boundaries, error handling, regressions, and tests are sound, including issues outside the written spec.
- **Codebase consistency** — naming, structure, and local conventions match surrounding code.

Classify unmet or unverifiable acceptance criteria and correctness bugs as critical. Fix critical findings, re-verify, and re-review affected areas. Reject incorrect findings with technical evidence. When necessary, revisit the agreement, renew affected approvals and record the pivot in the Journey log if documented. If the fix-and-re-review loop stops converging — repeated findings on the same area, or fixes that introduce new criticals — stop looping and report the impasse with the remaining findings instead of forcing a pass.

For human review feedback, verify each item against the codebase, clarify ambiguous items before editing, and implement validated items one at a time with verification. Check actual usage before expanding an unused path, and surface conflicts with prior user decisions instead of silently complying.

For parallel task work, review integrated task diffs at useful boundaries only when delaying review would compound risk.

## Finalize — commit the feature document

If a feature document exists, finalize only after acceptance, fresh verification and independent review pass, before finishing the branch:

1. Set `status: delivered` and bump `updated:`.
2. Check off completed tasks; leave incomplete tasks unchecked and do not claim delivery if they block acceptance.
3. When finalized, fill `Journey log` when needed and replace `Report` with:

```markdown
## Report

**What was built** — concise description of the final behavior.

**Verification** — commands, observed results and workflow evidence tied to acceptance.
```

Reconcile the design with approved behavior. A material discrepancy returns to approval, implementation, verification and review. Commit the finalized document on the feature branch when authorized. A reporting-only commit does not restart verification or review; CI may rerun. If required commit permission is missing, report the pending commit and pause before finishing.

## Finish

Do not auto-finish: confirm with the user before any irreversible action, including opening a PR or MR, merging, or pushing.

Report branch, base, head SHA, workspace, feature-doc path when available, and ask the user which way to finish — for example:

- local merge / open PR / push only / keep the branch;
- which base branch to merge or target;
- keep or remove the worktree.

Open PR or MR does not imply merge: unless the user also asked to merge, stop after opening — the merge always needs its own confirmation, whether the PR or MR was created here or already existed.

When the closing action changes where the spec lives, update `source` and commit it as documentation only: `{{pr-url}}` or `{{mr-url}}` after opening one, `{{branch-name}}` before a local merge.

Worktree pitfalls:

- Local merge and `gh pr merge` run from the main repository checkout — the base branch cannot be checked out while another worktree holds it.
- `git worktree remove` only on `.worktrees/` or the path scoped by the prompt / `AGENTS.md`.
