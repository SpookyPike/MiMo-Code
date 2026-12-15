---
name: git-workflow
description: "Git/GitHub workflow for branch-first development, early draft PRs, bounded commits, gitmoji + Conventional Commits, review fixes, rebases, stacked PRs, worktrees, and safe recovery. Use whenever Git operations, commit messages, or PR titles/descriptions are material. Repository-local policy always wins."
aliases: ["git", "github", "git-collab", "gitmoji", "commit-message", "conventional-commits"]
---

# Git & GitHub workflow

Default model: **branch first, draft PR early, bounded commits throughout**.

Repository-local policy (`CONTRIBUTING.md`, `AGENTS.md`, `.github/`, documented branch
rules) overrides this skill. Never invent repository facts from memory.

## 0. Acquire only the state you need

Before starting new work:

```bash
git status --short
git fetch origin --prune
BASE=$(gh repo view --json defaultBranchRef --jq '.defaultBranchRef.name')
git branch --show-current
git worktree list
```

For an existing PR or any rewrite/retarget operation, also inspect GitHub state:

```bash
gh pr view <N> --json headRefName,headRefOid,baseRefName,state,mergeable,reviewDecision,statusCheckRollup
git log --oneline --left-right --graph origin/<branch>...<branch>
```

Also check repository policy and existing PR templates before inventing conventions.
If the default branch is `main`, branch from current `origin/main`; otherwise use the
repository's actual default branch.

## 1. Default lifecycle: fresh branch -> early draft PR -> bounded commits

For a new task with no existing task branch/PR:

1. Fetch current remote state.
2. Create a short-lived topic branch from `origin/$BASE` **before editing project files**.
3. Implement the first coherent, reviewable unit.
4. Validate its commit message before committing.
5. Push the branch and immediately open a **draft PR**.
6. Continue the task as a sequence of bounded commits on that same PR branch.
7. Keep the PR description current as scope, validation, risks, or migration notes change.
8. Self-review the final diff and checks before marking the PR ready for review.

Do **not** create an empty/WIP commit only to make GitHub accept a PR. GitHub needs a real
difference between head and base; the first meaningful bounded commit is the bootstrap.

Typical start:

```bash
git fetch origin --prune
BASE=$(gh repo view --json defaultBranchRef --jq '.defaultBranchRef.name')
git switch -c feat/<short-slug> "origin/$BASE"   # use repo naming if it defines one

# implement one bounded unit

git add -- <explicit paths>
git diff --cached --check
git diff --cached

MSG='✨ feat(scope): add concise capability'
python3 "$SKILL/scripts/check_commit_msg.py" --message "$MSG"
git commit -m "$MSG"
git push -u origin HEAD

TITLE='✨ feat(scope): add concise capability'
python3 "$SKILL/scripts/check_commit_msg.py" --pr-title "$TITLE"
gh pr create --draft --base "$BASE" --head "$(git branch --show-current)" \
  --title "$TITLE" --body-file /tmp/pr-body.md
```

If the task already owns a branch or PR, continue there; do not open a duplicate PR.
If the current checkout is busy, use a worktree instead of disturbing unrelated work.

### Bounded commit rule

A commit is bounded when it represents one coherent state transition that a reviewer can
understand and, in normal circumstances, revert independently.

- Split **independent concerns**, not files.
- Keep implementation and the tests/docs required to make that implementation complete in
  the same commit when they are one semantic change.
- Avoid checkpoint/WIP commits in a review branch unless the repository explicitly wants
  them.
- Prefer each commit to leave the relevant scope buildable/testable.
- If one commit needs several unrelated explanations, split it.
- If the **PR** grows into multiple independently reviewable concerns, split the PR (or use
  a stack) rather than hiding the size behind many commits.

## 2. Commit format

Use:

```text
<gitmoji> <type>[optional scope][!]: <description>
```

Examples:

```text
✨ feat(api): add OAuth login
🐛 fix(auth): reject expired refresh tokens
♻️ refactor(cache): extract eviction policy
```

Load [references/gitmoji-mapping.md](references/gitmoji-mapping.md) when choosing the emoji
and type. Load [references/commit-format.md](references/commit-format.md) for breaking
changes, footers, reverts, and full formatting rules.

Core rules:

- The subject describes one semantic change in imperative mood.
- **Target <= 50 characters; hard cap 72 characters**, counting the full rendered subject.
- No trailing period.
- Body is optional. Use it for motivation, constraints, non-obvious consequences, or a
  deliberate omission; do not narrate the work session.
- Wrap prose body lines at 72 characters.
- Tests run, file lists, review rounds, and implementation chronology belong in the PR,
  not the commit body.
- A genuinely independent change gets another commit.

Validate **before** creating history:

```bash
python3 "$SKILL/scripts/check_commit_msg.py" --message "$MSG"
python3 "$SKILL/scripts/check_commit_msg.py" --range "$BASE..HEAD"
```

Do not create a too-long message and plan to amend it later. Pre-validation is the normal
path; rewriting pushed history for message cosmetics is not.

## 3. Pull requests

PRs are the live review surface for the task. Open them early as drafts and keep them
accurate while work evolves.

### Title

Use the same gitmoji + Conventional Commit shape as commits. A squash-merge repository may
reuse the PR title as the final commit title, so it must stand on its own.

- one line only;
- target <= 50 characters, hard cap 72;
- one primary semantic category;
- no issue number in the title unless repository policy or the user requires it;
- breaking change: use `!` and put migration detail in the body.

Validate before `gh pr create` or `gh pr edit`:

```bash
python3 "$SKILL/scripts/check_commit_msg.py" --pr-title "$TITLE"
```

### Body

If the repository provides a PR template, use it. Otherwise use the compact structure in
[references/pr-format.md](references/pr-format.md): **Summary**, **Validation**, and only
when needed **Notes / Risks / Migration**.

The body should explain the problem, the resulting change, and current validation state.
Do not copy the implementation plan, narrate every command, or duplicate the Commits tab.
Use closing keywords such as `Closes #123` in the body when an issue should close on merge.

Update metadata directly:

```bash
gh pr edit <N> --title "$TITLE" --body-file /tmp/pr-body.md
```

If a `gh` subcommand fails, inspect the error and use the documented `gh api` REST endpoint
when appropriate; do not bypass `gh` by scraping credential files.

### Draft -> ready for review

Keep the PR draft while scope is still moving. Before marking ready:

```bash
git diff --check "origin/$BASE...HEAD"
git diff --stat "origin/$BASE...HEAD"
git diff "origin/$BASE...HEAD"          # self-review the actual proposed change
git -c diff.external=difft diff "origin/$BASE...HEAD"   # optional: structural read, see §12
python3 "$SKILL/scripts/check_commit_msg.py" --range "origin/$BASE..HEAD"
```

Then ensure relevant tests/checks pass and the PR body reflects the final scope. GitHub
review state and CI are re-read after the last push; local Git alone is not enough.

## 4. Staging and push discipline

Use scoped staging by default:

```bash
git add -- <explicit paths>
git diff --cached --check
git diff --cached --stat
git diff --cached
```

Avoid bare `git add .` / `git add -A` when unrelated or untracked files may exist.

Before each normal push, verify the branch diff is still the intended PR delta:

```bash
git diff --stat "origin/$BASE...HEAD"
git log --oneline "origin/$BASE..HEAD"
git push
```

After the push, re-read the PR if one exists:

```bash
gh pr view <N> --json headRefOid,baseRefName,mergeable,reviewDecision,statusCheckRollup
```

## 5. Review fixes on an existing PR

- Work on the PR-owning branch, not a replacement branch.
- Address feedback in bounded follow-up commits.
- Stage only the intended paths and validate the message before commit.
- Do not rewrite pushed history during active human review merely to beautify commits;
  force-pushing breaks review anchors.
- Reply factually to addressed threads; resolve only what is actually fixed.
- Re-request review when material behavior changed.

If the repository squash-merges, fixup-style history can be consolidated at merge time;
clean semantic commits are still preferred during review because the Commits tab is part
of the review surface.

## 6. Stacked PRs and squash-merge fallout

Use a stack when the next reviewable change depends on an unmerged lower change.
Each layer must remain a focused diff.

```text
main/default
└── PR A branch
    └── PR B branch
```

Create B from A's current **PR head**, not from a remembered local branch:

```bash
A_HEAD=$(gh pr view <A> --json headRefOid --jq .headRefOid)
git worktree add ../b-wt -b feat/b "$A_HEAD"
```

When A is squash-merged, A's old commits are not ancestors of the new base. Rebuild B
before retargeting it:

```bash
git fetch origin --prune
OLD_A_HEAD=<recorded A head>
git rebase --onto "origin/$BASE" "$OLD_A_HEAD" <b-branch>

git diff --stat "origin/$BASE...<b-branch>"
git log --oneline "origin/$BASE..<b-branch>"
```

Only after the diff contains B alone:

```bash
gh pr edit <B> --base "$BASE"
git fetch origin --prune
git rev-parse "origin/<b-branch>"   # verify expected remote head
git push --force-with-lease origin <b-branch>
```

If the lease refuses, stop and inspect the remote movement. Never drop to bare `--force`.

## 7. Worktrees, experiments, and cleanup

Use worktrees to isolate concurrent work:

```bash
git worktree add ../<name>-wt -b <branch> "origin/$BASE"
git worktree list
```

Before deleting a branch/worktree, check for unique state:

```bash
git -C <wt> status --porcelain
git -C <wt> log --oneline "origin/$BASE..<branch>"
git -C <wt> ls-files --others --exclude-standard
git -C <wt> status --porcelain --ignored
```

`not pushed` does not mean `safe to delete`: local commits, untracked files, ignored
artifacts, local config, and credentials can all be unique.

For a stale experimental branch with valuable content but bad ancestry, transplant the
**intended delta** onto a fresh branch from current base; do not merge stale ancestry into
production merely because the experiment worked.

## 8. History rewrites

Normal work should not need them. Rewrite only when there is a concrete reason, such as
normalizing your own dependent PR after a squash merge or cleaning your own unpushed
history.

Before a lease push:

```bash
git fetch origin --prune
git rev-parse "origin/<branch>"      # confirm the remote head you expect
git push --force-with-lease origin <branch>
```

Never rewrite a protected branch, someone else's published work, or an actively reviewed
shared branch without resolving ownership first.

## 9. Safety invariants

1. **PR diff = intended change.** Verify against the actual remote base.
2. **No direct push to protected/default branches** when the repository requires PRs.
3. **No blind force push.** Use `--force-with-lease` only after fetching and verifying the
   remote head.
4. **No destructive cleanup over unknown local state.** Inspect tracked, untracked,
   ignored, and local-only commits first.
5. **No accidental staging.** Explicit paths by default.
6. **No invented repository policy.** Local repository rules override this skill.
7. **No message-rewrite churn.** Validate commit and PR titles before creating/updating
   them.
8. **Re-read GitHub after head changes.** Mergeability, CI, and review conclusions can
   change after every push.

## 10. STOP conditions

Stop and surface the conflict instead of improvising when:

- branch ownership is ambiguous or the remote head moved unexpectedly;
- a rewrite would affect someone else's published/reviewed work;
- unique local or ignored data may be destroyed;
- actual PR base/head topology differs from the assumed stack;
- repository policy forbids the planned operation;
- a lease push refuses;
- the proposed PR diff contains unrelated or already-merged work.

## 11. Completion checklist

Before reporting a Git task complete:

- [ ] branch/PR ownership and base are correct;
- [ ] new work started from current `origin/$BASE` unless a stack/existing PR required a
      different base;
- [ ] draft PR was opened after the first meaningful commit for a new task;
- [ ] commits are bounded and their messages pass the checker;
- [ ] PR title passes the checker and body is current;
- [ ] diff vs base contains only intended changes;
- [ ] relevant checks/tests passed or failures are explicitly reported;
- [ ] GitHub state was re-read after the last push;
- [ ] unrelated local work and evidence-bearing worktrees remain intact;
- [ ] no merge is performed unless the user or repository workflow explicitly calls for it.

## 12. Structural diff (difftastic)

When a line diff obscures a move, rename, or re-indented block, read the same diff with
`difft` (difftastic) — it compares syntax trees and shows a moved function as a move, not
40 deletions plus 40 additions. Pass it per command; never write it into git config, and
never touch the user's own `git diff`.

```bash
git -c diff.external=difft diff "origin/$BASE...HEAD"       # branch range
git -c diff.external=difft diff --cached                     # staged self-review
git -c diff.external=difft show --ext-diff <rev>             # show/log need --ext-diff
difft --check-only --exit-code old new                       # script gate (both flags)
```

For agent-readable output use `--color=never --syntax-highlight=off`; add `--width <cols>`
when wrapping splits an expression mid-line. Full reference: `reference/TOOLS.md`
§difftastic.

## References

- [references/commit-format.md](references/commit-format.md) — full commit/title grammar.
- [references/pr-format.md](references/pr-format.md) — compact PR body and lifecycle rules.
- [references/gitmoji-mapping.md](references/gitmoji-mapping.md) — deterministic emoji/type
  mapping.
- `scripts/check_commit_msg.py` — commit-message and PR-title validator.
